import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHubSpotClient } from '../../src/connectors/hubspot/client.js';
import { PROPERTY_GROUP, SYNC_PROPERTIES, SYNC_SCOPE } from '../../src/lib/gates/crm-sync.js';
import { createMockHubSpot, type MockHubSpot } from './mock-hubspot.js';
import { serveMockHubSpot, type ServedMockHubSpot } from './mock-hubspot-server.js';
import { HUBSPOT_SEED } from './crm-sync-seed.js';

/**
 * The local HubSpot mock used by `npm run crm-sync:local`: the real client over
 * real HTTP, with the stand-in's rules intact on the wire.
 */
let hub: MockHubSpot;
let served: ServedMockHubSpot;

beforeAll(async () => {
  hub = createMockHubSpot(HUBSPOT_SEED);
  served = await serveMockHubSpot(hub, 0);
});
afterAll(async () => { await served.close(); });

describe('local HubSpot mock over HTTP', () => {
  it('listens on loopback only', () => {
    expect(served.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it('the real client sets up, writes and reads through it', async () => {
    const client = createHubSpotClient({ token: hub.token, writableProperties: SYNC_PROPERTIES, baseUrl: served.url });
    const setup = await client.ensureProperties(PROPERTY_GROUP, SYNC_SCOPE);
    expect(setup.created).toHaveLength(SYNC_SCOPE.length);
    const res = await client.updateCompanies([{ id: '101', properties: { coldpath_priority: 'P0' } }]);
    expect(res.failed).toEqual([]);
    const read = await client.readCompanies(['101', '999'], ['name', 'coldpath_priority']);
    expect(read.found.get('101')).toMatchObject({ name: 'The Kroger Co.', coldpath_priority: 'P0' });
    expect(read.missing).toEqual(['999']);
  });

  it('keeps the token rule and strict validation on the wire', async () => {
    const r = await fetch(`${served.url}/crm/v3/objects/companies/batch/read`, {
      method: 'POST', body: JSON.stringify({ properties: ['name'], inputs: [{ id: '101' }] }),
    });
    expect(r.status).toBe(401);
    const bad = await fetch(`${served.url}/crm/v3/objects/companies/batch/update`, {
      method: 'POST', headers: { authorization: `Bearer ${hub.token}` },
      body: JSON.stringify({ inputs: [{ id: '101', properties: { coldpath_priority: 'P9' } }] }),
    });
    expect(bad.status).toBe(400);
    expect(hub.companies.get('101')?.coldpath_priority).toBe('P0');
  });

  it('a person can edit a defined field through the page endpoint, and only a defined one', async () => {
    const edit = (body: unknown) => fetch(`${served.url}/__mock/edit`, { method: 'POST', body: JSON.stringify(body) });
    expect((await edit({ id: '101', property: 'coldpath_priority', value: 'P1' })).status).toBe(200);
    expect(hub.companies.get('101')?.coldpath_priority).toBe('P1');
    expect((await edit({ id: '101', property: 'not_a_property', value: 'x' })).status).toBe(400);
    expect((await edit({ id: '999', property: 'name', value: 'x' })).status).toBe(404);
    const state = await (await fetch(`${served.url}/__mock/state`)).json() as { companies: { id: string }[] };
    expect(state.companies.map((c) => c.id)).toEqual(['101', '102', '103']);
    const page = await fetch(served.url);
    expect(await page.text()).toContain('NOT HUBSPOT');
  });
});
