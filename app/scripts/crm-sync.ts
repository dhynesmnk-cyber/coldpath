/**
 * The HubSpot sync button, from the command line, until the app has a UI.
 *
 *   node dist/scripts/crm-sync.js setup
 *       Creates the "coldpath" property group and the six agreed company
 *       properties on the HubSpot portal. Idempotent. Needs HUBSPOT_TOKEN only.
 *
 *   node dist/scripts/crm-sync.js preview --tenant <uuid> --user <email>
 *       The dry run. Prints the exact diff and a plan hash. Writes nothing.
 *
 *   node dist/scripts/crm-sync.js confirm --tenant <uuid> --user <email> --plan <hash> [--override <crmId:property> ...]
 *       Writes what that preview showed, or refuses if anything moved since.
 *
 * Environment: HUBSPOT_TOKEN (private-app token), DATABASE_URL (connects as the
 * application role, so RLS applies), COLDPATH_LIBRARY_URL (optional, for brief links).
 *
 * The user is looked up in the tenant and acts with their granted roles; the
 * same permission check, audit trail and write scope apply as in the app.
 */
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { and, eq, isNull } from 'drizzle-orm';
import * as schema from '../src/db/schema/index.js';
import { appUser, roleGrant } from '../src/db/schema/index.js';
import { tenantCtx, withTenant, type Db } from '../src/db/client.js';
import { createHubSpotClient } from '../src/connectors/hubspot/client.js';
import { PROPERTY_GROUP, SYNC_PROPERTIES, SYNC_SCOPE, type SyncPlan } from '../src/lib/gates/crm-sync.js';
import type { RequestContext, Role } from '../src/lib/auth/types.js';
import { StalePreviewError, confirmCrmSync, previewCrmSync } from '../src/services/crm-sync.js';

const out = (s = ''): void => { process.stdout.write(`${s}\n`); };

function args(argv: string[]): { cmd: string; opt: Map<string, string[]> } {
  const [cmd = '', ...rest] = argv;
  const opt = new Map<string, string[]>();
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i] ?? '';
    if (!k.startsWith('--')) throw new Error(`unexpected argument: ${k}`);
    const v = rest[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${k} needs a value`);
    opt.set(k.slice(2), [...(opt.get(k.slice(2)) ?? []), v]);
    i++;
  }
  return { cmd, opt };
}

const one = (opt: Map<string, string[]>, k: string): string => {
  const v = opt.get(k)?.[0];
  if (!v) throw new Error(`--${k} is required`);
  return v;
};

function printPlan(plan: SyncPlan): void {
  if (plan.rows.length === 0) out('No changes. HubSpot already matches every agreed field on every eligible company.');
  for (const r of plan.rows) {
    const note = r.kind === 'conflict' ? `CONFLICT, held unless you pass --override ${r.key}` : r.kind;
    out(`  ${r.name} [${r.crmId}]  ${r.property}: "${r.from}" -> "${r.to}"  (${note})`);
  }
  if (plan.skipped.length > 0) out('\nSkipped:');
  for (const s of plan.skipped) out(`  ${s.name}: ${s.detail}`);
  out(`\nplan ${plan.planHash}`);
}

async function contextFor(db: Db, tenantId: string, email: string): Promise<RequestContext> {
  return withTenant(db, tenantCtx(tenantId), async (tx) => {
    const [u] = await tx.select().from(appUser).where(eq(appUser.email, email));
    if (!u?.isActive) throw new Error(`no active user ${email} in tenant ${tenantId}`);
    const grants = await tx.select({ role: roleGrant.role, expiresAt: roleGrant.expiresAt })
      .from(roleGrant).where(and(eq(roleGrant.userId, u.id), isNull(roleGrant.scope)));
    const now = Date.now();
    const roles: Role[] = grants.filter((g) => !g.expiresAt || g.expiresAt.getTime() > now).map((g) => g.role);
    return {
      principal: { userId: u.id, tenantId, email: u.email, displayName: u.displayName, initials: u.initials,
        roles, isActive: u.isActive, sessionId: 'cli' },
      tenantId, ip: null, userAgent: 'coldpath-crm-sync-cli',
    };
  });
}

async function main(): Promise<void> {
  const { cmd, opt } = args(process.argv.slice(2));
  const token = process.env.HUBSPOT_TOKEN;
  if (!token) throw new Error('HUBSPOT_TOKEN is not set');
  const baseUrl = process.env.HUBSPOT_BASE_URL;
  const hubspot = createHubSpotClient({ token, writableProperties: SYNC_PROPERTIES, ...(baseUrl ? { baseUrl } : {}) });

  if (cmd === 'setup') {
    const r = await hubspot.ensureProperties(PROPERTY_GROUP, SYNC_SCOPE);
    out(`created: ${r.created.join(', ') || 'none'}`);
    out(`already present: ${r.existing.join(', ') || 'none'}`);
    return;
  }
  if (cmd !== 'preview' && cmd !== 'confirm') throw new Error('usage: crm-sync setup | preview | confirm (see the header of scripts/crm-sync.ts)');

  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const sql = postgres(url, { max: 1 });
  try {
    const db = drizzle(sql, { schema }) as unknown as Db;
    const ctx = await contextFor(db, one(opt, 'tenant'), one(opt, 'user'));
    const deps = { hubspot, libraryBaseUrl: process.env.COLDPATH_LIBRARY_URL ?? null };
    if (cmd === 'preview') {
      printPlan(await previewCrmSync(db, ctx, deps));
      out('Nothing was written. To write it: confirm --plan <hash>');
      return;
    }
    try {
      const r = await confirmCrmSync(db, ctx, deps, { planHash: one(opt, 'plan'), overrides: opt.get('override') ?? [] });
      out(`written: ${r.written.length} field(s) · held: ${r.held.length} · skipped: ${r.skipped.length} · failed: ${r.failed.length}`);
      for (const f of r.failed) out(`  failed ${f.crmId}: ${f.message}`);
      if (r.failed.length > 0) process.exitCode = 2;
    } catch (e) {
      if (e instanceof StalePreviewError) {
        out('Refused: HubSpot or the engine changed since that preview. Nothing was written. Current diff:\n');
        printPlan(e.current);
        process.exitCode = 3;
        return;
      }
      throw e;
    }
  } finally {
    await sql.end();
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
