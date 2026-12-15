import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { tenantCtx, withTenant } from '../../src/db/client.js';
import { account, auditLog, crmSyncValue } from '../../src/db/schema/index.js';
import { createHubSpotClient } from '../../src/connectors/hubspot/client.js';
import { PROPERTY_GROUP, SYNC_PROPERTIES, SYNC_SCOPE } from '../../src/lib/gates/crm-sync.js';
import { AuthError, type RequestContext, type Role } from '../../src/lib/auth/types.js';
import { StalePreviewError, confirmCrmSync, previewCrmSync, type CrmSyncDeps } from '../../src/services/crm-sync.js';
import { setupHarness, TENANT_A, TENANT_B, type Harness } from './harness.js';
import { createMockHubSpot, type MockHubSpot } from './mock-hubspot.js';
import { HUBSPOT_SEED, seedCrmSync } from './crm-sync-seed.js';

/**
 * The HubSpot sync end to end: a real migrated database with RLS on, the real
 * service and the real client, against the HubSpot stand-in.
 */
let h: Harness;
let hub: MockHubSpot;
let deps: CrmSyncDeps;
const ids: Record<string, string> = {};

const ctxFor = (userId: string, roles: Role[], tenantId = TENANT_A): RequestContext => ({
  principal: { userId, tenantId, email: `${userId}@x`, displayName: 'T', initials: 'T', roles, isActive: true, sessionId: 's' },
  tenantId, ip: null, userAgent: null,
});
const marketing = (): RequestContext => ctxFor(ids.mkt ?? '', ['marketing']);

const auditRows = () => withTenant(h.db, tenantCtx(TENANT_A), (tx) =>
  tx.select().from(auditLog).where(eq(auditLog.resourceType, 'crm_sync')));

beforeAll(async () => {
  h = await setupHarness();
  const seed = await seedCrmSync(h.db);
  Object.assign(ids, seed.accounts, { mkt: seed.mkt, rep: seed.rep, brief: seed.brief });
  hub = createMockHubSpot(HUBSPOT_SEED);
  const hubspot = createHubSpotClient({ token: hub.token, writableProperties: SYNC_PROPERTIES, fetch: hub.fetch, sleep: () => Promise.resolve() });
  await hubspot.ensureProperties(PROPERTY_GROUP, SYNC_SCOPE);
  deps = { hubspot, libraryBaseUrl: 'https://coldpath.example/' };
}, 180_000);

afterAll(async () => { await h.close(); });

describe('HubSpot sync — preview, confirm, conflicts, refusals', () => {
  it('preview shows the exact diff, skips with reasons, and writes nothing', async () => {
    const plan = await previewCrmSync(h.db, marketing(), deps);
    expect(plan.rows.map((r) => r.property).sort()).toEqual(SYNC_SCOPE.map((f) => f.property).sort());
    expect(plan.rows.every((r) => r.crmId === '101' && r.kind === 'new')).toBe(true);
    const byProp = Object.fromEntries(plan.rows.map((r) => [r.property, r.to]));
    expect(byProp).toEqual({
      coldpath_fit_score: '94', coldpath_priority: 'P0', coldpath_status: 'published',
      coldpath_last_researched: '2026-09-09',
      coldpath_brief_url: `https://coldpath.example/library/${ids.brief ?? ''}`,
      coldpath_top_signal: 'DOJ / EPA Clean Air Act settlement — $100M mandated retrofit',
    });
    expect(Object.fromEntries(plan.skipped.map((s) => [s.name, s.reason]))).toEqual({
      'Americold Realty Trust': 'customer',
      'Burwell Enterprises': 'no_crm_link',
      NewCold: 'company_not_found',
      'Tyson Foods, Inc.': 'not_approved',
    });
    expect(plan.skipped.some((s) => s.name === 'Tenant B Prospect')).toBe(false);
    expect(hub.writes()).toHaveLength(0);
  });

  it('a rep or viewer cannot preview or confirm, and the refusal is audited', async () => {
    for (const roles of [['rep'], ['viewer'], ['sales_lead']] as Role[][]) {
      await expect(previewCrmSync(h.db, ctxFor(ids.rep ?? '', roles), deps)).rejects.toMatchObject({ code: 'forbidden' });
    }
    await expect(confirmCrmSync(h.db, ctxFor(ids.rep ?? '', ['rep']), deps, { planHash: 'x' })).rejects.toBeInstanceOf(AuthError);
    const denied = (await auditRows()).filter((r) => r.action === 'auth.denied');
    expect(denied.length).toBe(4);
    expect(hub.writes()).toHaveLength(0);
  });

  it('confirming an out-of-date preview is refused and nothing is written', async () => {
    await expect(confirmCrmSync(h.db, marketing(), deps, { planHash: '0000000000000000' }))
      .rejects.toBeInstanceOf(StalePreviewError);
    expect(hub.writes()).toHaveLength(0);
    const refused = (await auditRows()).filter((r) => r.action === 'crm.sync' && r.outcome === 'deny');
    expect(refused).toHaveLength(1);
  });

  it('confirming writes only the agreed fields, records them, and audits the press', async () => {
    const plan = await previewCrmSync(h.db, marketing(), deps);
    const res = await confirmCrmSync(h.db, marketing(), deps, { planHash: plan.planHash });
    expect(res.written).toHaveLength(6);
    expect(res.failed).toEqual([]);

    const sent = hub.writes().flatMap((w) => (w.body as { inputs: { properties: Record<string, string> }[] }).inputs);
    expect(sent.flatMap((i) => Object.keys(i.properties)).every((k) => SYNC_PROPERTIES.has(k))).toBe(true);
    expect(hub.companies.get('101')).toMatchObject({ coldpath_fit_score: '94', lifecyclestage: 'opportunity', name: 'The Kroger Co.' });
    expect(hub.companies.get('103')?.coldpath_fit_score).toBeUndefined();
    expect(hub.companies.get('102')?.coldpath_fit_score).toBeUndefined();

    const recorded = await withTenant(h.db, tenantCtx(TENANT_A), (tx) => tx.select().from(crmSyncValue));
    expect(recorded).toHaveLength(6);
    expect(recorded.every((r) => r.writtenBy === ids.mkt)).toBe(true);

    const ok = (await auditRows()).filter((r) => r.action === 'crm.sync' && r.outcome === 'allow');
    expect(ok).toHaveLength(1);
    expect((ok[0]?.meta as { written: unknown[] }).written).toHaveLength(6);
  });

  it('a second preview finds nothing to do', async () => {
    const plan = await previewCrmSync(h.db, marketing(), deps);
    expect(plan.rows).toHaveLength(0);
  });

  it('a person\'s edit in HubSpot is held as a conflict; the engine\'s own change still goes through', async () => {
    hub.humanEdit('101', 'coldpath_priority', 'P1');
    await h.db.update(account).set({ icpScore: 96 }).where(eq(account.id, ids['The Kroger Co.'] ?? ''));

    const plan = await previewCrmSync(h.db, marketing(), deps);
    expect(plan.rows.map((r) => [r.property, r.from, r.to, r.kind])).toEqual([
      ['coldpath_fit_score', '94', '96', 'update'],
      ['coldpath_priority', 'P1', 'P0', 'conflict'],
    ]);
    const res = await confirmCrmSync(h.db, marketing(), deps, { planHash: plan.planHash });
    expect(res.written.map((r) => r.property)).toEqual(['coldpath_fit_score']);
    expect(res.held.map((r) => r.key)).toEqual(['101:coldpath_priority']);
    expect(hub.companies.get('101')?.coldpath_priority).toBe('P1');
    expect(hub.companies.get('101')?.coldpath_fit_score).toBe('96');
  });

  it('a conflict is overwritten only when a person explicitly overrides it', async () => {
    const plan = await previewCrmSync(h.db, marketing(), deps);
    expect(plan.rows.map((r) => r.key)).toEqual(['101:coldpath_priority']);
    await confirmCrmSync(h.db, marketing(), deps, { planHash: plan.planHash, overrides: ['101:coldpath_priority'] });
    expect(hub.companies.get('101')?.coldpath_priority).toBe('P0');
    expect((await previewCrmSync(h.db, marketing(), deps)).rows).toHaveLength(0);
  });

  it('if HubSpot changes between preview and confirm, the confirm is refused', async () => {
    await h.db.update(account).set({ icpScore: 97 }).where(eq(account.id, ids['The Kroger Co.'] ?? ''));
    const plan = await previewCrmSync(h.db, marketing(), deps);
    hub.humanEdit('101', 'coldpath_fit_score', '50');
    const before = hub.writes().length;
    await expect(confirmCrmSync(h.db, marketing(), deps, { planHash: plan.planHash })).rejects.toBeInstanceOf(StalePreviewError);
    expect(hub.writes()).toHaveLength(before);
  });

  it('the engine never clears a field', async () => {
    await h.db.update(account).set({ priority: null }).where(eq(account.id, ids['The Kroger Co.'] ?? ''));
    const plan = await previewCrmSync(h.db, marketing(), deps);
    expect(plan.rows.some((r) => r.property === 'coldpath_priority')).toBe(false);
  });

  it('sync records are tenant-isolated, and the audit trail cannot be edited', async () => {
    const asB = await withTenant(h.db, tenantCtx(TENANT_B), (tx) => tx.select().from(crmSyncValue));
    expect(asB).toHaveLength(0);
    await expect(withTenant(h.db, tenantCtx(TENANT_A), (tx) =>
      tx.update(auditLog).set({ reason: 'edited' }).where(eq(auditLog.resourceType, 'crm_sync')))).rejects.toThrow();
  });
});
