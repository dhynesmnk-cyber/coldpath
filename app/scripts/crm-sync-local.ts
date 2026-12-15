/**
 * The HubSpot sync, run end to end on this machine against a local HubSpot mock.
 * No HubSpot account, no token, no Postgres server.
 *
 *   npm run crm-sync:local                  run the walkthrough and exit
 *   npm run crm-sync:local -- --serve       then keep the mock open, and press Sync again at a prompt
 *   npm run crm-sync:local -- --pause       wait for Enter between steps (for recording)
 *   npm run crm-sync:local -- --port 8100   use another port (default 8099)
 *
 * What is real here: the migrated schema with row-level security forced on, the
 * sync service, its permission check and audit log, and the HubSpot client
 * making real HTTP requests. What is not: HubSpot. The mock answers on
 * 127.0.0.1 with the same strict rules as the stand-in the tests use
 * (tests/integration/mock-hubspot.ts). The data is the integration test's
 * scenario (tests/integration/crm-sync-seed.ts), not customer data.
 */
import { createInterface } from 'node:readline/promises';
import { eq } from 'drizzle-orm';
import { tenantCtx, withTenant } from '../src/db/client.js';
import { account, appUser, auditLog } from '../src/db/schema/index.js';
import { createHubSpotClient } from '../src/connectors/hubspot/client.js';
import { PROPERTY_GROUP, SYNC_PROPERTIES, SYNC_SCOPE, type SyncPlan } from '../src/lib/gates/crm-sync.js';
import { AuthError, type RequestContext, type Role } from '../src/lib/auth/types.js';
import { StalePreviewError, confirmCrmSync, previewCrmSync, type CrmSyncDeps } from '../src/services/crm-sync.js';
import { setupHarness, TENANT_A } from '../tests/integration/harness.js';
import { createMockHubSpot } from '../tests/integration/mock-hubspot.js';
import { serveMockHubSpot } from '../tests/integration/mock-hubspot-server.js';
import { HUBSPOT_SEED, seedCrmSync } from '../tests/integration/crm-sync-seed.js';
import { formatPlan } from './crm-sync-format.js';

const out = (s = ''): void => { process.stdout.write(`${s}\n`); };
const argv = process.argv.slice(2);
const flag = (name: string): boolean => argv.includes(`--${name}`);
const portArg = argv[argv.indexOf('--port') + 1];
const PORT = argv.includes('--port') ? Number(portArg) : 8099;

let stepNo = 0;
const rl = flag('pause') ? createInterface({ input: process.stdin, output: process.stdout }) : null;
async function step(title: string): Promise<void> {
  if (rl && stepNo > 0) await rl.question('\n  [Enter] next step ');
  stepNo += 1;
  out(`\n── ${stepNo}. ${title} ${'─'.repeat(Math.max(4, 66 - title.length))}`);
}
const plan = (p: SyncPlan): void => { for (const l of formatPlan(p)) out(l ? `  ${l}` : ''); };

async function main(): Promise<void> {
  if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) throw new Error(`--port needs a port number, got ${String(portArg)}`);
  out('COLDPATH HubSpot sync: local run against a HubSpot mock');
  out('Real: schema + row-level security, sync service, permission check, audit log, HTTP client.');
  out('Not real: HubSpot. Nothing leaves this machine.');

  await step('Start an in-memory Postgres and the local HubSpot mock');
  const h = await setupHarness();
  const seed = await seedCrmSync(h.db);
  const hub = createMockHubSpot(HUBSPOT_SEED);
  const served = await serveMockHubSpot(hub, PORT);
  const hubspot = createHubSpotClient({ token: hub.token, writableProperties: SYNC_PROPERTIES, baseUrl: served.url });
  const deps: CrmSyncDeps = { hubspot, libraryBaseUrl: 'https://coldpath.local/' };
  out(`  Postgres (PGlite): ${h.tables} tables, row-level security forced on ${h.securedTables.length}`);
  out(`  HubSpot mock:      ${served.url}  (open it in a browser to watch the fields land)`);
  out(`  HubSpot companies: ${[...hub.companies].map(([id, c]) => `${id} ${c.name ?? ''}`).join(' · ')}`);

  const ctx = (who: 'mkt' | 'rep', roles: Role[]): RequestContext => ({
    principal: { userId: seed[who], tenantId: TENANT_A, email: seed.users[who].email, displayName: seed.users[who].name,
      initials: seed.users[who].name.split(/\s+/).map((w) => w[0] ?? '').join('').slice(0, 2), roles, isActive: true, sessionId: 'local' },
    tenantId: TENANT_A, ip: null, userAgent: 'coldpath-crm-sync-local',
  });
  const marketing = ctx('mkt', ['marketing']);
  const rep = ctx('rep', ['rep']);
  const kroger = (): Record<string, string> => hub.companies.get('101') ?? {};
  const showKroger = (): void => {
    const c = kroger();
    out(`  HubSpot 101 now: name "${c.name ?? ''}", lifecyclestage "${c.lifecyclestage ?? ''}" (HubSpot's own fields, untouched)`);
    for (const f of SYNC_SCOPE) out(`    ${f.property.padEnd(26)} ${c[f.property] ?? '—'}`);
  };

  try {
    await step('Setup: create the Coldpath property group and the six agreed properties');
    const s = await hubspot.ensureProperties(PROPERTY_GROUP, SYNC_SCOPE);
    out(`  created: ${s.created.join(', ') || 'none'}`);

    await step(`${seed.users.rep.name} (rep) presses Sync`);
    try {
      await previewCrmSync(h.db, rep, deps);
      throw new Error('a rep was allowed to preview: this should never happen');
    } catch (e) {
      if (!(e instanceof AuthError)) throw e;
      out(`  Refused: ${e.message}. The refusal is in the audit log.`);
    }

    await step(`${seed.users.mkt.name} (marketing) presses Sync: the preview`);
    const first = await previewCrmSync(h.db, marketing, deps);
    plan(first);
    out(`\n  Write requests HubSpot has received: ${hub.writes().length}. A preview writes nothing.`);

    await step(`${seed.users.mkt.name} confirms that preview`);
    const r1 = await confirmCrmSync(h.db, marketing, deps, { planHash: first.planHash });
    out(`  written: ${r1.written.length} field(s) · held: ${r1.held.length} · failed: ${r1.failed.length}`);
    showKroger();

    await step('Meanwhile: a person edits priority in HubSpot, and the engine re-scores Kroger');
    const edit = await fetch(`${served.url}/__mock/edit`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: '101', property: 'coldpath_priority', value: 'P1' }),
    });
    if (!edit.ok) throw new Error(`mock edit failed: ${edit.status}`);
    await h.db.update(account).set({ icpScore: 96 }).where(eq(account.id, seed.accounts['The Kroger Co.'] ?? ''));
    out('  HubSpot: coldpath_priority P0 -> P1, set by a person in HubSpot');
    out('  Engine:  fit score 94 -> 96');

    await step(`${seed.users.mkt.name} presses Sync again: the preview`);
    const second = await previewCrmSync(h.db, marketing, deps);
    plan(second);

    await step('Someone confirms the FIRST preview, which is now out of date');
    try {
      await confirmCrmSync(h.db, marketing, deps, { planHash: first.planHash });
      throw new Error('a stale preview was confirmed: this should never happen');
    } catch (e) {
      if (!(e instanceof StalePreviewError)) throw e;
      out(`  Refused: preview ${e.expected} is out of date. Nothing was written.`);
    }

    await step(`${seed.users.mkt.name} confirms the current preview, with no override`);
    const r2 = await confirmCrmSync(h.db, marketing, deps, { planHash: second.planHash });
    out(`  written: ${r2.written.map((w) => w.property).join(', ') || 'none'}`);
    out(`  held:    ${r2.held.map((w) => `${w.property} (HubSpot keeps the person's ${w.from})`).join(', ') || 'none'}`);
    showKroger();

    const printAudit = async (): Promise<void> => {
      const rows = await withTenant(h.db, tenantCtx(TENANT_A), (tx) =>
        tx.select({ at: auditLog.at, action: auditLog.action, outcome: auditLog.outcome, reason: auditLog.reason,
          meta: auditLog.meta, who: appUser.displayName })
          .from(auditLog).leftJoin(appUser, eq(appUser.id, auditLog.userId))
          .where(eq(auditLog.resourceType, 'crm_sync')).orderBy(auditLog.at));
      for (const a of rows) {
        const m = (a.meta ?? {}) as { written?: unknown[]; held?: unknown[]; overridden?: unknown[] };
        const detail = a.action === 'crm.sync' && a.outcome === 'allow'
          ? `written ${m.written?.length ?? 0}, held ${m.held?.length ?? 0}, overridden ${m.overridden?.length ?? 0}`
          : a.reason ?? '';
        out(`  ${a.at.toISOString().slice(11, 19)}  ${(a.who ?? '?').padEnd(16)} ${a.action.padEnd(12)} ${a.outcome.padEnd(6)} ${detail}`);
      }
    };
    await step('The audit log (append-only; the database refuses edits and deletes)');
    await printAudit();

    out('\nDone. Every call above went over HTTP to the local mock; HubSpot itself was never contacted.');
    out('To overwrite a held field, the presser confirms with an explicit override (CLI: --override 101:coldpath_priority).');
    out('For a real portal: set HUBSPOT_TOKEN (a private-app token) and DATABASE_URL, then npm run crm-sync -- setup, preview, confirm.');

    if (flag('serve')) {
      out(`\nThe mock is still running at ${served.url}. Edit a field there as the person in HubSpot,`);
      out(`then press Sync here as ${seed.users.mkt.name}:`);
      out('  preview                                  the dry run (writes nothing)');
      out('  confirm [--override crmId:property ...]  write the last preview; overwrite only the conflicts you name');
      out('  audit                                    the audit log');
      out('  quit                                     stop (or Ctrl+C)');
      let last: SyncPlan | null = null;
      const run = async (line: string): Promise<void> => {
        const [cmd = '', ...rest] = line.trim().split(/\s+/);
        if (cmd === '') return;
        if (cmd === 'preview') { last = await previewCrmSync(h.db, marketing, deps); plan(last); return; }
        if (cmd === 'audit') { await printAudit(); return; }
        if (cmd === 'confirm') {
          if (!last) { out('  Preview first: confirm writes exactly what a preview showed.'); return; }
          try {
            const overrides = rest.filter((t) => t !== '--override');
            const r = await confirmCrmSync(h.db, marketing, deps, { planHash: last.planHash, overrides });
            out(`  written: ${r.written.map((w) => `${w.crmId}:${w.property}`).join(', ') || 'none'}`);
            out(`  held:    ${r.held.map((w) => w.key).join(', ') || 'none'}`);
            for (const f of r.failed) out(`  failed ${f.crmId}: ${f.message}`);
            last = null;
          } catch (e) {
            if (!(e instanceof StalePreviewError)) throw e;
            out('  Refused: HubSpot or the engine changed since that preview. Nothing was written. Current diff:');
            plan(e.current);
            last = e.current;
          }
          return;
        }
        out('  Commands: preview · confirm [--override crmId:property ...] · audit · quit');
      };
      const input = rl ?? createInterface({ input: process.stdin, output: process.stdout });
      input.setPrompt('\nsync> ');
      await new Promise<void>((resolve) => {
        let queue = Promise.resolve();
        input.on('line', (line) => {
          if (line.trim() === 'quit') { input.close(); return; }
          queue = queue.then(() => run(line)).catch((e: unknown) => {
            out(`  error: ${e instanceof Error ? e.message : String(e)}`);
          }).then(() => { input.prompt(); });
        });
        input.on('SIGINT', () => { input.close(); });
        input.on('close', () => { void queue.then(() => { resolve(); }); });
        input.prompt();
      });
      input.close();
    }
  } finally {
    rl?.close();
    await served.close();
    await h.close();
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
