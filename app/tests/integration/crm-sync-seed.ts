import { and, eq } from 'drizzle-orm';
import type { Db } from '../../src/db/client.js';
import { account, appUser, deliverable, signal, source } from '../../src/db/schema/index.js';
import { TENANT_A, TENANT_B } from './harness.js';

/**
 * The HubSpot sync scenario, shared by tests/integration/crm-sync.test.ts and
 * scripts/crm-sync-local.ts, so the local run is the tested scenario and not a
 * second, hand-tuned one. Call it on a fresh setupHarness() database.
 *
 * Engine side (tenant A):
 *   The Kroger Co.        published, HubSpot 101   -> eligible
 *   Tyson Foods, Inc.     in review, HubSpot 102   -> skipped: not approved
 *   NewCold               published, HubSpot 404   -> skipped: no such HubSpot company
 *   Burwell Enterprises   published, no HubSpot id -> skipped: no CRM link
 *   Americold (harness)   customer,  HubSpot 103   -> skipped: customer
 * Tenant B has an account on the same HubSpot id 101; tenant A must never see it.
 *
 * Kroger has two signals: a high-impact one backed by a DOJ release (confidence 3)
 * and a newer critical one backed only by trade press. Only the first may leave.
 */
export const HUBSPOT_SEED: Record<string, Record<string, string>> = {
  '101': { name: 'The Kroger Co.', lifecyclestage: 'opportunity' },
  '102': { name: 'Tyson Foods' },
  '103': { name: 'Americold', lifecyclestage: 'customer' },
};

export interface CrmSyncSeed {
  /** Marketing user id. */
  mkt: string;
  /** Rep user id. */
  rep: string;
  /** Published brief for Kroger. */
  brief: string;
  /** Account ids by canonical name. */
  accounts: Record<string, string>;
  users: { mkt: { email: string; name: string }; rep: { email: string; name: string } };
}

export async function seedCrmSync(db: Db): Promise<CrmSyncSeed> {
  const users = {
    mkt: { email: 'mb@ndustrial.test', name: 'Madeline Belvin' },
    rep: { email: 'do@ndustrial.test', name: 'D. Okafor' },
  };
  const [mkt, rep] = await db.insert(appUser).values([
    { tenantId: TENANT_A, idpSubject: 'm1', email: users.mkt.email, displayName: users.mkt.name },
    { tenantId: TENANT_A, idpSubject: 'r1', email: users.rep.email, displayName: users.rep.name },
  ]).returning();

  const rows = await db.insert(account).values([
    { tenantId: TENANT_A, canonicalName: 'The Kroger Co.', crmId: '101', status: 'published', priority: 'P0', icpScore: 94,
      researchedAt: new Date('2026-09-09T12:00:00Z') },
    { tenantId: TENANT_A, canonicalName: 'Tyson Foods, Inc.', crmId: '102', status: 'in_review', priority: 'P0', icpScore: 88 },
    { tenantId: TENANT_A, canonicalName: 'NewCold', crmId: '404', status: 'published', priority: 'P1', icpScore: 91 },
    { tenantId: TENANT_A, canonicalName: 'Burwell Enterprises', status: 'published', priority: 'P2', icpScore: 78 },
    { tenantId: TENANT_B, canonicalName: 'Tenant B Prospect', crmId: '101', status: 'published', priority: 'P0', icpScore: 99 },
  ]).returning();
  const accounts: Record<string, string> = {};
  for (const r of rows) accounts[r.canonicalName] = r.id;
  // The harness's Americold customer gets a HubSpot link too: it must still never sync.
  await db.update(account).set({ crmId: '103', status: 'published' }).where(eq(account.canonicalName, 'Americold Realty Trust'));

  const kroger = accounts['The Kroger Co.'] ?? '';
  const [doj, trade] = await db.insert(source).values([
    { tenantId: TENANT_A, accountId: kroger, kind: 'enforcement', title: 'DOJ ENRD press release', licence: 'public', confidence: 3 },
    { tenantId: TENANT_A, accountId: kroger, kind: 'news', title: 'Trade press', licence: 'public', confidence: 2 },
  ]).returning();
  await db.insert(signal).values([
    { tenantId: TENANT_A, accountId: kroger, type: 'compliance', occurredOn: '2026-05-14', impact: 'high',
      title: 'DOJ / EPA Clean Air Act settlement — $100M mandated retrofit', detail: 'd', sourceIds: [doj?.id] },
    // Newer and critical, but only trade press behind it: it must not leave the engine.
    { tenantId: TENANT_A, accountId: kroger, type: 'leadership', occurredOn: '2026-09-01', impact: 'critical',
      title: 'Rumoured leadership change', detail: 'd', sourceIds: [trade?.id] },
  ]);
  await db.insert(deliverable).values([
    { tenantId: TENANT_A, accountId: kroger, type: 'brief', version: 1, status: 'superseded', body: {} },
    { tenantId: TENANT_A, accountId: kroger, type: 'brief', version: 2, status: 'published', body: {} },
  ]);
  const [brief] = await db.select({ id: deliverable.id }).from(deliverable)
    .where(and(eq(deliverable.accountId, kroger), eq(deliverable.version, 2)));

  return { mkt: mkt?.id ?? '', rep: rep?.id ?? '', brief: brief?.id ?? '', accounts, users };
}
