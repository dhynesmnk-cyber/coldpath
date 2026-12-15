import { createHash } from 'node:crypto';

/**
 * The CRM sync gate — change request 2 in BRIEF-LEDGER.md:
 *
 *   "Make it separate from HubSpot, but sync the exact things we want with a button."
 *
 * Pure: no database, no network, no logging. It takes what the engine holds,
 * what HubSpot holds, and what the engine last wrote, and returns a plan. The
 * service shows the plan, a person confirms it, and only then does anything
 * move. Every rule a stakeholder could ask about lives in this file.
 */

/** HubSpot property definition, in the shape the properties API accepts. */
export interface SyncField {
  readonly property: string;
  readonly label: string;
  readonly description: string;
  readonly type: 'string' | 'number' | 'date' | 'enumeration';
  readonly fieldType: 'text' | 'number' | 'date' | 'select';
  readonly options?: readonly string[];
}

/** Every property the engine writes is prefixed, so it never touches a HubSpot-native field. */
export const PROPERTY_PREFIX = 'coldpath_';
export const PROPERTY_GROUP = { name: 'coldpath', label: 'Coldpath' } as const;

/**
 * The agreed scope. Adding a field here is a change request: it widens what the
 * engine may write into someone else's system, so it is reviewed as one.
 */
export const SYNC_SCOPE = [
  { property: 'coldpath_fit_score', label: 'Coldpath fit score', type: 'number', fieldType: 'number',
    description: 'ICP fit, 0-100, from the approved research record.' },
  { property: 'coldpath_priority', label: 'Coldpath priority', type: 'enumeration', fieldType: 'select',
    options: ['P0', 'P1', 'P2', 'P3'], description: 'Engine priority for the approved account.' },
  { property: 'coldpath_status', label: 'Coldpath research status', type: 'string', fieldType: 'text',
    description: 'published or working. Only approved accounts are ever synced.' },
  { property: 'coldpath_last_researched', label: 'Coldpath last researched', type: 'date', fieldType: 'date',
    description: 'Date of the approved research run.' },
  { property: 'coldpath_brief_url', label: 'Coldpath brief link', type: 'string', fieldType: 'text',
    description: 'Link to the published account brief in the Rep Library.' },
  { property: 'coldpath_top_signal', label: 'Coldpath top signal', type: 'string', fieldType: 'text',
    description: 'Headline of the strongest critical/high signal backed by a confidence-3 source.' },
] as const satisfies readonly SyncField[];

export type SyncProperty = (typeof SYNC_SCOPE)[number]['property'];
export const SYNC_PROPERTIES: ReadonlySet<string> = new Set(SYNC_SCOPE.map((f) => f.property));

/** Account statuses that mean a person has approved the research. */
export const APPROVED_STATUSES: ReadonlySet<string> = new Set(['published', 'working']);

export class OutOfScopeWriteError extends Error {
  constructor(readonly properties: readonly string[]) {
    super(`refusing to write properties outside the agreed sync scope: ${properties.join(', ')}`);
    this.name = 'OutOfScopeWriteError';
  }
}

/** Throws before anything is sent if a write names a property outside the scope. */
export function assertInScope(properties: Iterable<string>): void {
  const bad = [...properties].filter((p) => !SYNC_PROPERTIES.has(p));
  if (bad.length > 0) throw new OutOfScopeWriteError(bad);
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

export interface EngineAccount {
  readonly accountId: string;
  readonly name: string;
  readonly crmId: string | null;
  readonly isCustomer: boolean;
  readonly status: string;
  /** Values already rendered to HubSpot's string form. Empty string = the engine has no value. */
  readonly values: Readonly<Record<SyncProperty, string>>;
}

/** What HubSpot holds now, keyed by company id. A missing key means HubSpot did not return it. */
export type HubSpotState = ReadonlyMap<string, Readonly<Record<string, string | null | undefined>>>;

/** What the engine itself last wrote, by account id then property. */
export type LastWritten = ReadonlyMap<string, Readonly<Partial<Record<SyncProperty, string>>>>;

export type SkipReason = 'customer' | 'not_approved' | 'no_crm_link' | 'duplicate_crm_link' | 'company_not_found';

export interface Skip {
  readonly accountId: string;
  readonly name: string;
  readonly crmId: string | null;
  readonly reason: SkipReason;
  readonly detail: string;
}

/**
 * new      — HubSpot is empty and the engine has never written this field.
 * update   — HubSpot still holds exactly what the engine last wrote; only the engine moved.
 * conflict — someone or something else set this value. Held unless a person overrides it.
 */
export type RowKind = 'new' | 'update' | 'conflict';

export interface PlanRow {
  readonly accountId: string;
  readonly name: string;
  readonly crmId: string;
  readonly property: SyncProperty;
  readonly from: string;
  readonly to: string;
  readonly kind: RowKind;
  /** Stable key a person uses to override a conflict: `<crmId>:<property>`. */
  readonly key: string;
}

export interface SyncPlan {
  readonly rows: readonly PlanRow[];
  readonly skipped: readonly Skip[];
  /** Hash of the exact diff. Confirming requires it, so what was previewed is what gets written. */
  readonly planHash: string;
}

const norm = (v: string | null | undefined): string => (v ?? '').trim();

/** Why an account may not sync, or null if it may. Order matters: the first reason wins. */
export function ineligibility(a: EngineAccount): { reason: SkipReason; detail: string } | null {
  if (a.isCustomer) {
    return { reason: 'customer', detail: 'Existing customer. The engine holds no prospect fields for customers (C5).' };
  }
  if (!APPROVED_STATUSES.has(a.status)) {
    const detail = a.status === 'in_review'
      ? 'In review. Nothing syncs until a person approves it.'
      : `Status "${a.status}". Nothing syncs until the research is approved and published.`;
    return { reason: 'not_approved', detail };
  }
  if (!a.crmId || a.crmId.trim() === '') {
    return { reason: 'no_crm_link', detail: 'No HubSpot company linked. Linking is done on import, not guessed here.' };
  }
  return null;
}

/**
 * Build the diff. Rules, each one tested:
 *   - Only approved, non-customer accounts with exactly one HubSpot link are eligible.
 *   - Only properties in SYNC_SCOPE appear, whatever the inputs contain.
 *   - The engine never clears a value: an empty engine value produces no row.
 *   - A value someone else set is a conflict, not an update.
 */
export function planSync(accounts: readonly EngineAccount[], hubspot: HubSpotState, lastWritten: LastWritten): SyncPlan {
  const rows: PlanRow[] = [];
  const skipped: Skip[] = [];

  const linkCount = new Map<string, number>();
  for (const a of accounts) {
    if (a.crmId && ineligibility(a) === null) linkCount.set(a.crmId, (linkCount.get(a.crmId) ?? 0) + 1);
  }

  for (const a of accounts) {
    const why = ineligibility(a);
    if (why) { skipped.push({ accountId: a.accountId, name: a.name, crmId: a.crmId, ...why }); continue; }
    const crmId = a.crmId ?? '';
    if ((linkCount.get(crmId) ?? 0) > 1) {
      skipped.push({ accountId: a.accountId, name: a.name, crmId, reason: 'duplicate_crm_link',
        detail: `HubSpot company ${crmId} is linked to more than one account. Resolve the link before syncing (G4).` });
      continue;
    }
    const company = hubspot.get(crmId);
    if (!company) {
      skipped.push({ accountId: a.accountId, name: a.name, crmId, reason: 'company_not_found',
        detail: `HubSpot did not return company ${crmId}. It may have been merged or deleted; nothing is written.` });
      continue;
    }
    const written = lastWritten.get(a.accountId) ?? {};
    for (const f of SYNC_SCOPE) {
      const to = norm(a.values[f.property]);
      if (to === '') continue; // never clears
      const from = norm(company[f.property]);
      if (from === to) continue;
      const lw = written[f.property];
      let kind: RowKind;
      if (lw !== undefined) kind = from === norm(lw) ? 'update' : 'conflict';
      else kind = from === '' ? 'new' : 'conflict';
      rows.push({ accountId: a.accountId, name: a.name, crmId, property: f.property, from, to, kind,
        key: `${crmId}:${f.property}` });
    }
  }

  rows.sort((x, y) => x.key.localeCompare(y.key));
  skipped.sort((x, y) => x.name.localeCompare(y.name) || x.accountId.localeCompare(y.accountId));
  return { rows, skipped, planHash: hashRows(rows) };
}

function hashRows(rows: readonly PlanRow[]): string {
  const canonical = JSON.stringify(rows.map((r) => [r.crmId, r.property, r.from, r.to, r.kind, r.accountId]));
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

export class UnknownOverrideError extends Error {
  constructor(readonly keys: readonly string[]) {
    super(`override names no conflict in this plan: ${keys.join(', ')}`);
    this.name = 'UnknownOverrideError';
  }
}

/**
 * Which rows a confirmation writes: every new and update row, plus only the
 * conflicts a person explicitly overrode. An override that matches no conflict
 * is refused rather than ignored, because a typo would otherwise read as
 * "I overrode it" while nothing happened.
 */
export function selectWrites(plan: SyncPlan, overrides: readonly string[] = []): { write: PlanRow[]; held: PlanRow[] } {
  const conflicts = new Set(plan.rows.filter((r) => r.kind === 'conflict').map((r) => r.key));
  const unknown = overrides.filter((k) => !conflicts.has(k));
  if (unknown.length > 0) throw new UnknownOverrideError(unknown);
  const chosen = new Set(overrides);
  const write: PlanRow[] = [];
  const held: PlanRow[] = [];
  for (const r of plan.rows) (r.kind !== 'conflict' || chosen.has(r.key) ? write : held).push(r);
  return { write, held };
}

/** Group selected rows into one property map per HubSpot company, ready for a batch update. */
export function toCompanyUpdates(rows: readonly PlanRow[]): { id: string; properties: Record<string, string> }[] {
  const by = new Map<string, Record<string, string>>();
  for (const r of rows) {
    const props = by.get(r.crmId) ?? {};
    props[r.property] = r.to;
    by.set(r.crmId, props);
  }
  const out = [...by.entries()].map(([id, properties]) => ({ id, properties }));
  for (const u of out) assertInScope(Object.keys(u.properties));
  return out;
}
