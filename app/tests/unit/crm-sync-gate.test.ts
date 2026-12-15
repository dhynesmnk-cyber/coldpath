import { describe, expect, it } from 'vitest';
import {
  OutOfScopeWriteError, SYNC_SCOPE, UnknownOverrideError, assertInScope, ineligibility, planSync,
  selectWrites, toCompanyUpdates, type EngineAccount, type HubSpotState, type LastWritten,
} from '../../src/lib/gates/crm-sync.js';

const values = (o: Partial<EngineAccount['values']> = {}): EngineAccount['values'] => ({
  coldpath_fit_score: '94', coldpath_priority: 'P0', coldpath_status: 'published',
  coldpath_last_researched: '2026-09-09', coldpath_brief_url: 'https://cp/library/b1',
  coldpath_top_signal: 'DOJ / EPA settlement', ...o,
});
const acct = (o: Partial<EngineAccount> = {}): EngineAccount => ({
  accountId: 'a1', name: 'The Kroger Co.', crmId: '101', isCustomer: false, status: 'published', values: values(), ...o,
});
const hs = (entries: Record<string, Record<string, string | null>>): HubSpotState => new Map(Object.entries(entries));
const none: LastWritten = new Map();

describe('eligibility — only approved prospects with one HubSpot link', () => {
  it('customers are refused before anything else is considered (C5)', () => {
    expect(ineligibility(acct({ isCustomer: true, status: 'in_review', crmId: null }))?.reason).toBe('customer');
  });
  it('in-review and researching accounts are refused until a person approves them', () => {
    expect(ineligibility(acct({ status: 'in_review' }))?.reason).toBe('not_approved');
    expect(ineligibility(acct({ status: 'researching' }))?.reason).toBe('not_approved');
    expect(ineligibility(acct({ status: 'working' }))).toBeNull();
  });
  it('an approved account with no HubSpot link is skipped, not guessed', () => {
    expect(ineligibility(acct({ crmId: null }))?.reason).toBe('no_crm_link');
    expect(ineligibility(acct({ crmId: '  ' }))?.reason).toBe('no_crm_link');
  });
  it('two accounts claiming one HubSpot company are both skipped (G4)', () => {
    const p = planSync([acct(), acct({ accountId: 'a2', name: 'Kroger dup' })], hs({ '101': {} }), none);
    expect(p.rows).toHaveLength(0);
    expect(p.skipped.map((s) => s.reason)).toEqual(['duplicate_crm_link', 'duplicate_crm_link']);
  });
  it('a company HubSpot did not return is skipped with a reason; nothing is written for it', () => {
    const p = planSync([acct()], hs({}), none);
    expect(p.rows).toHaveLength(0);
    expect(p.skipped[0]?.reason).toBe('company_not_found');
  });
});

describe('the diff', () => {
  it('fills an empty HubSpot company with every agreed field, marked new', () => {
    const p = planSync([acct()], hs({ '101': {} }), none);
    expect(p.rows.map((r) => r.property).sort()).toEqual(SYNC_SCOPE.map((f) => f.property).sort());
    expect(new Set(p.rows.map((r) => r.kind))).toEqual(new Set(['new']));
  });
  it('produces nothing when HubSpot already matches', () => {
    const p = planSync([acct()], hs({ '101': { ...values() } }), none);
    expect(p.rows).toHaveLength(0);
  });
  it('never clears a value: an empty engine value produces no row', () => {
    const p = planSync([acct({ values: values({ coldpath_top_signal: '' }) })], hs({ '101': { coldpath_top_signal: 'set by a rep' } }), none);
    expect(p.rows.find((r) => r.property === 'coldpath_top_signal')).toBeUndefined();
  });
  it('ignores properties outside the scope, whatever HubSpot returns', () => {
    const p = planSync([acct()], hs({ '101': { ...values(), name: 'Kroger', hubspot_owner_id: '7' } }), none);
    expect(p.rows).toHaveLength(0);
  });
  it('is an update when HubSpot still holds what the engine last wrote', () => {
    const lw: LastWritten = new Map([['a1', { coldpath_fit_score: '91' }]]);
    const p = planSync([acct()], hs({ '101': { ...values(), coldpath_fit_score: '91' } }), lw);
    expect(p.rows).toEqual([expect.objectContaining({ property: 'coldpath_fit_score', from: '91', to: '94', kind: 'update' })]);
  });
  it('is a conflict when a person changed the value after the engine wrote it', () => {
    const lw: LastWritten = new Map([['a1', { coldpath_priority: 'P0' }]]);
    const p = planSync([acct({ values: values({ coldpath_priority: 'P1' }) })], hs({ '101': { ...values(), coldpath_priority: 'P2' } }), lw);
    expect(p.rows).toEqual([expect.objectContaining({ property: 'coldpath_priority', from: 'P2', to: 'P1', kind: 'conflict' })]);
  });
  it('is a conflict when HubSpot holds a value the engine never wrote', () => {
    const p = planSync([acct()], hs({ '101': { ...values(), coldpath_priority: 'P2' } }), none);
    expect(p.rows[0]?.kind).toBe('conflict');
  });
});

describe('the plan hash ties the confirmation to what was previewed', () => {
  it('is stable for the same inputs and changes when HubSpot changes', () => {
    const a = planSync([acct()], hs({ '101': {} }), none);
    const b = planSync([acct()], hs({ '101': {} }), none);
    const c = planSync([acct()], hs({ '101': { coldpath_priority: 'P2' } }), none);
    expect(a.planHash).toBe(b.planHash);
    expect(c.planHash).not.toBe(a.planHash);
  });
});

describe('selecting writes', () => {
  const lw: LastWritten = new Map([['a1', { coldpath_fit_score: '91' }]]);
  const plan = planSync([acct()], hs({ '101': { ...values(), coldpath_fit_score: '91', coldpath_priority: 'P2' } }), lw);

  it('holds conflicts unless overridden', () => {
    const { write, held } = selectWrites(plan);
    expect(write.map((r) => r.property)).toEqual(['coldpath_fit_score']);
    expect(held.map((r) => r.key)).toEqual(['101:coldpath_priority']);
  });
  it('writes an overridden conflict', () => {
    const { write, held } = selectWrites(plan, ['101:coldpath_priority']);
    expect(write).toHaveLength(2);
    expect(held).toHaveLength(0);
  });
  it('refuses an override that names no conflict, rather than ignoring it', () => {
    expect(() => selectWrites(plan, ['101:coldpath_fit_score'])).toThrow(UnknownOverrideError);
    expect(() => selectWrites(plan, ['999:coldpath_priority'])).toThrow(UnknownOverrideError);
  });
  it('groups writes per company', () => {
    expect(toCompanyUpdates(selectWrites(plan, ['101:coldpath_priority']).write))
      .toEqual([{ id: '101', properties: { coldpath_fit_score: '94', coldpath_priority: 'P0' } }]);
  });
});

describe('scope is structural', () => {
  it('assertInScope refuses native and unknown properties', () => {
    expect(() => { assertInScope(['coldpath_fit_score', 'lifecyclestage']); }).toThrow(OutOfScopeWriteError);
    expect(() => { assertInScope(['coldpath_secret']); }).toThrow(OutOfScopeWriteError);
    expect(() => { assertInScope(SYNC_SCOPE.map((f) => f.property)); }).not.toThrow();
  });
  it('every agreed property is prefixed, so none can collide with a HubSpot-native field', () => {
    for (const f of SYNC_SCOPE) expect(f.property.startsWith('coldpath_')).toBe(true);
  });
});
