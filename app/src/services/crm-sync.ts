import { and, eq, inArray, isNotNull, or } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { tenantCtx, withTenant } from '../db/client.js';
import { account, crmSyncValue, deliverable, signal, source } from '../db/schema/index.js';
import type { HubSpotClient } from '../connectors/hubspot/client.js';
import { can } from '../lib/auth/permissions.js';
import { requirePrincipal, requireTenant } from '../lib/auth/middleware.js';
import { AuthError, type RequestContext } from '../lib/auth/types.js';
import {
  APPROVED_STATUSES, SYNC_SCOPE, planSync, selectWrites, toCompanyUpdates,
  type EngineAccount, type LastWritten, type PlanRow, type Skip, type SyncPlan, type SyncProperty,
} from '../lib/gates/crm-sync.js';
import { audit, type AuditEntry } from './audit.js';

/**
 * HubSpot sync — change request 2 in BRIEF-LEDGER.md.
 *
 * Two calls, always in this order:
 *   previewCrmSync  reads the engine and HubSpot and returns the exact diff. Writes nothing.
 *   confirmCrmSync  takes the preview's planHash, re-reads both sides, and refuses if the
 *                   diff has changed since the person looked at it. Then it writes the
 *                   new and update rows, plus only the conflicts the person overrode.
 *
 * Network calls happen outside database transactions; each database step runs in
 * its own tenant-scoped transaction. Every confirmation — written, refused or
 * failed — is recorded in the append-only audit log.
 */

export interface CrmSyncDeps {
  readonly hubspot: HubSpotClient;
  /** Base URL of the Rep Library, for brief links. Omit and brief links are left out. */
  readonly libraryBaseUrl?: string | null;
}

export interface ConfirmInput {
  readonly planHash: string;
  /** Conflict keys (`<crmId>:<property>`) the person chose to overwrite. */
  readonly overrides?: readonly string[];
}

export interface ConfirmResult {
  readonly planHash: string;
  readonly written: readonly PlanRow[];
  readonly held: readonly PlanRow[];
  readonly failed: readonly { crmId: string; message: string }[];
  readonly skipped: readonly Skip[];
}

/** The diff changed between preview and confirm. Nothing was written; preview again. */
export class StalePreviewError extends Error {
  constructor(readonly expected: string, readonly current: SyncPlan) {
    super(`preview ${expected} is out of date (now ${current.planHash}); nothing was written — preview again`);
    this.name = 'StalePreviewError';
  }
}

const IMPACT_RANK: Record<string, number> = { critical: 0, high: 1 };
const isoDate = (d: Date | null): string => (d ? d.toISOString().slice(0, 10) : '');

async function auditInOwnTx(db: Db, tenantId: string, entry: AuditEntry): Promise<void> {
  try {
    await withTenant(db, tenantCtx(tenantId), (tx) => audit(tx, entry).then(() => undefined));
  } catch {
    // audit() logs its own failures; an audit problem must not mask the result.
  }
}

async function requireSyncPermission(db: Db, ctx: RequestContext, step: 'preview' | 'confirm'): Promise<{ tenantId: string; userId: string }> {
  const principal = requirePrincipal(ctx);
  const tenantId = requireTenant(ctx);
  if (!can(principal.roles, 'crm.sync')) {
    await auditInOwnTx(db, tenantId, {
      tenantId, userId: principal.userId, action: 'auth.denied', resourceType: 'crm_sync',
      resourceId: step, outcome: 'deny', reason: `roles [${principal.roles.join(', ')}] lack 'crm.sync'`,
      ip: ctx.ip, userAgent: ctx.userAgent,
    });
    throw new AuthError('forbidden', 'crm.sync not granted');
  }
  return { tenantId, userId: principal.userId };
}

/** Everything the planner needs from the engine side, read in one tenant-scoped transaction. */
async function loadEngineSide(db: Db, tenantId: string, deps: CrmSyncDeps): Promise<{ accounts: EngineAccount[]; lastWritten: LastWritten }> {
  return withTenant(db, tenantCtx(tenantId), async (tx) => {
    const accts = await tx.select({
      id: account.id, name: account.canonicalName, crmId: account.crmId, isCustomer: account.isCustomer,
      status: account.status, icpScore: account.icpScore, priority: account.priority, researchedAt: account.researchedAt,
    }).from(account).where(or(isNotNull(account.crmId), inArray(account.status, [...APPROVED_STATUSES] as ('published' | 'working')[])));

    const ids = accts.map((a) => a.id);
    if (ids.length === 0) return { accounts: [], lastWritten: new Map() };

    const briefs = await tx.select({ id: deliverable.id, accountId: deliverable.accountId, version: deliverable.version })
      .from(deliverable)
      .where(and(inArray(deliverable.accountId, ids), eq(deliverable.type, 'brief'), eq(deliverable.status, 'published')));
    const briefBy = new Map<string, { id: string; version: number }>();
    for (const b of briefs) {
      const cur = briefBy.get(b.accountId);
      if (!cur || b.version > cur.version) briefBy.set(b.accountId, b);
    }

    const sigs = await tx.select({
      accountId: signal.accountId, title: signal.title, impact: signal.impact,
      occurredOn: signal.occurredOn, sourceIds: signal.sourceIds,
    }).from(signal).where(and(inArray(signal.accountId, ids), inArray(signal.impact, ['critical', 'high'])));
    const srcIds = [...new Set(sigs.flatMap((s) => (Array.isArray(s.sourceIds) ? s.sourceIds : []).map(String)))];
    const srcConf = new Map<string, number>();
    if (srcIds.length > 0) {
      for (const s of await tx.select({ id: source.id, confidence: source.confidence }).from(source).where(inArray(source.id, srcIds))) {
        srcConf.set(s.id, s.confidence);
      }
    }
    // Only a signal with at least one confidence-3 source may leave the engine (G7).
    const topBy = new Map<string, string>();
    const eligible = sigs
      .filter((s) => (Array.isArray(s.sourceIds) ? s.sourceIds : []).some((id) => (srcConf.get(String(id)) ?? 0) >= 3))
      .sort((x, y) => (IMPACT_RANK[x.impact] ?? 9) - (IMPACT_RANK[y.impact] ?? 9) || y.occurredOn.localeCompare(x.occurredOn));
    for (const s of eligible) if (!topBy.has(s.accountId)) topBy.set(s.accountId, s.title.slice(0, 240));

    const written = await tx.select({ accountId: crmSyncValue.accountId, property: crmSyncValue.property, value: crmSyncValue.value })
      .from(crmSyncValue).where(inArray(crmSyncValue.accountId, ids));
    const lastWritten = new Map<string, Partial<Record<SyncProperty, string>>>();
    for (const w of written) {
      const m = lastWritten.get(w.accountId) ?? {};
      m[w.property as SyncProperty] = w.value;
      lastWritten.set(w.accountId, m);
    }

    const base = deps.libraryBaseUrl ? deps.libraryBaseUrl.replace(/\/$/, '') : null;
    const accounts: EngineAccount[] = accts.map((a) => {
      const brief = briefBy.get(a.id);
      return {
        accountId: a.id, name: a.name, crmId: a.crmId, isCustomer: a.isCustomer, status: a.status,
        values: {
          coldpath_fit_score: a.icpScore === null ? '' : String(a.icpScore),
          coldpath_priority: a.priority ?? '',
          coldpath_status: a.status,
          coldpath_last_researched: isoDate(a.researchedAt),
          coldpath_brief_url: brief && base ? `${base}/library/${brief.id}` : '',
          coldpath_top_signal: topBy.get(a.id) ?? '',
        },
      };
    });
    return { accounts, lastWritten };
  });
}

async function buildPlan(db: Db, tenantId: string, deps: CrmSyncDeps): Promise<SyncPlan> {
  const { accounts, lastWritten } = await loadEngineSide(db, tenantId, deps);
  const ids = [...new Set(accounts.filter((a) => a.crmId && !a.isCustomer && APPROVED_STATUSES.has(a.status)).map((a) => a.crmId ?? ''))];
  const { found } = ids.length > 0
    ? await deps.hubspot.readCompanies(ids, SYNC_SCOPE.map((f) => f.property))
    : { found: new Map<string, Record<string, string | null>>() };
  return planSync(accounts, found, lastWritten);
}

/** Step 1 — the dry run. Reads both sides, returns the exact diff, writes nothing anywhere. */
export async function previewCrmSync(db: Db, ctx: RequestContext, deps: CrmSyncDeps): Promise<SyncPlan> {
  const { tenantId } = await requireSyncPermission(db, ctx, 'preview');
  return buildPlan(db, tenantId, deps);
}

/** Step 2 — the button press. Writes only what was previewed, and only what may be written. */
export async function confirmCrmSync(db: Db, ctx: RequestContext, deps: CrmSyncDeps, input: ConfirmInput): Promise<ConfirmResult> {
  const { tenantId, userId } = await requireSyncPermission(db, ctx, 'confirm');
  const plan = await buildPlan(db, tenantId, deps);

  if (plan.planHash !== input.planHash) {
    await auditInOwnTx(db, tenantId, {
      tenantId, userId, action: 'crm.sync', resourceType: 'crm_sync', resourceId: input.planHash,
      outcome: 'deny', reason: 'stale_preview: HubSpot or the engine changed after the preview; nothing written',
      ip: ctx.ip, userAgent: ctx.userAgent, meta: { previewed: input.planHash, current: plan.planHash },
    });
    throw new StalePreviewError(input.planHash, plan);
  }

  const { write, held } = selectWrites(plan, input.overrides ?? []);
  const updates = toCompanyUpdates(write);
  const result = updates.length > 0 ? await deps.hubspot.updateCompanies(updates) : { updated: [], failed: [] };
  const ok = new Set(result.updated);
  const written = write.filter((r) => ok.has(r.crmId));
  const failed = result.failed.map((f) => ({ crmId: f.id, message: f.message }));

  // Record only what HubSpot confirmed, so the next preview's conflict check is sound.
  if (written.length > 0) {
    await withTenant(db, tenantCtx(tenantId), async (tx) => {
      for (const r of written) {
        await tx.insert(crmSyncValue)
          .values({ tenantId, accountId: r.accountId, crmId: r.crmId, property: r.property, value: r.to, writtenBy: userId })
          .onConflictDoUpdate({
            target: [crmSyncValue.tenantId, crmSyncValue.accountId, crmSyncValue.property],
            set: { crmId: r.crmId, value: r.to, writtenBy: userId, writtenAt: new Date() },
          });
      }
    });
  }

  await auditInOwnTx(db, tenantId, {
    tenantId, userId, action: 'crm.sync', resourceType: 'crm_sync', resourceId: plan.planHash,
    outcome: failed.length > 0 ? 'error' : 'allow',
    reason: failed.length > 0 ? `${failed.length} compan${failed.length === 1 ? 'y' : 'ies'} not updated by HubSpot` : null,
    ip: ctx.ip, userAgent: ctx.userAgent,
    meta: {
      planHash: plan.planHash,
      written: written.map((r) => ({ crmId: r.crmId, property: r.property, from: r.from, to: r.to, kind: r.kind })),
      held: held.map((r) => r.key),
      overridden: (input.overrides ?? []).slice(),
      skipped: plan.skipped.map((s) => ({ accountId: s.accountId, reason: s.reason })),
      failed,
    },
  });

  return { planHash: plan.planHash, written, held, failed, skipped: plan.skipped };
}
