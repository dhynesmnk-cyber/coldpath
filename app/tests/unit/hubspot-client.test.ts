import { describe, expect, it } from 'vitest';
import { HubSpotError, HubSpotScopeError, createHubSpotClient } from '../../src/connectors/hubspot/client.js';
import { PROPERTY_GROUP, SYNC_PROPERTIES, SYNC_SCOPE } from '../../src/lib/gates/crm-sync.js';
import { createMockHubSpot } from '../integration/mock-hubspot.js';

const setup = (seed: Record<string, Record<string, string>> = { '101': { name: 'The Kroger Co.' } }) => {
  const hub = createMockHubSpot(seed);
  const slept: number[] = [];
  const client = createHubSpotClient({
    token: hub.token, writableProperties: SYNC_PROPERTIES, fetch: hub.fetch, baseUrl: 'https://api.hubapi.com',
    sleep: (ms) => { slept.push(ms); return Promise.resolve(); },
  });
  return { hub, client, slept };
};

describe('HubSpot client — write scope is enforced before any request', () => {
  it('refuses a native property and sends nothing', async () => {
    const { hub, client } = setup();
    await expect(client.updateCompanies([{ id: '101', properties: { coldpath_fit_score: '94', lifecyclestage: 'customer' } }]))
      .rejects.toBeInstanceOf(HubSpotScopeError);
    expect(hub.requests).toHaveLength(0);
  });
  it('refuses to create a property outside the allowlist', async () => {
    const { hub, client } = setup();
    await expect(client.ensureProperties(PROPERTY_GROUP, [{ property: 'domain', label: 'x', description: 'x', type: 'string', fieldType: 'text' }]))
      .rejects.toBeInstanceOf(HubSpotScopeError);
    expect(hub.requests).toHaveLength(0);
  });
});

describe('HubSpot client — talking to the API', () => {
  it('creates the property group and the six agreed properties once, then finds them existing', async () => {
    const { hub, client } = setup();
    const first = await client.ensureProperties(PROPERTY_GROUP, SYNC_SCOPE);
    expect(first.created).toHaveLength(SYNC_SCOPE.length);
    expect(hub.groups.has('coldpath')).toBe(true);
    const second = await client.ensureProperties(PROPERTY_GROUP, SYNC_SCOPE);
    expect(second).toEqual({ created: [], existing: SYNC_SCOPE.map((f) => f.property) });
  });
  it('reads companies and reports the ones HubSpot does not have (207)', async () => {
    const { client } = setup();
    const r = await client.readCompanies(['101', '404'], ['coldpath_fit_score']);
    expect([...r.found.keys()]).toEqual(['101']);
    expect(r.missing).toEqual(['404']);
  });
  it('writes agreed properties once they exist on the portal', async () => {
    const { hub, client } = setup();
    await client.ensureProperties(PROPERTY_GROUP, SYNC_SCOPE);
    const r = await client.updateCompanies([{ id: '101', properties: { coldpath_fit_score: '94', coldpath_priority: 'P0' } }]);
    expect(r).toEqual({ updated: ['101'], failed: [] });
    expect(hub.companies.get('101')).toMatchObject({ coldpath_fit_score: '94', coldpath_priority: 'P0' });
  });
  it('surfaces HubSpot validation errors instead of reporting success', async () => {
    const { client } = setup();
    // Properties not yet created on the portal: HubSpot rejects the whole batch.
    await expect(client.updateCompanies([{ id: '101', properties: { coldpath_fit_score: '94' } }]))
      .rejects.toMatchObject({ name: 'HubSpotError', status: 400, category: 'VALIDATION_ERROR' });
  });
  it('honours Retry-After on 429, then succeeds', async () => {
    const { hub, client, slept } = setup();
    hub.rateLimitNext(2, 3);
    const r = await client.readCompanies(['101'], ['coldpath_fit_score']);
    expect(r.found.has('101')).toBe(true);
    expect(slept).toEqual([3000, 3000]);
  });
  it('a bad token is an error, never an empty result', async () => {
    const hub = createMockHubSpot({ '101': {} });
    const client = createHubSpotClient({ token: 'wrong', writableProperties: SYNC_PROPERTIES, fetch: hub.fetch });
    await expect(client.readCompanies(['101'], [])).rejects.toBeInstanceOf(HubSpotError);
  });
});
