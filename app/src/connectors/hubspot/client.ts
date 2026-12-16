/**
 * HubSpot CRM v3 connector — companies and company properties only.
 *
 * Fetch and normalise; no domain knowledge. The one rule it does hold is the
 * write allowlist, passed in at construction: `updateCompanies` refuses any
 * property outside it BEFORE a request is made. The separation from HubSpot
 * that the brief asked for is enforced by this client, not by the goodwill of
 * whoever calls it.
 *
 * Auth is a HubSpot private-app token (Bearer). The token needs
 * crm.objects.companies.read, crm.objects.companies.write and
 * crm.schemas.companies.write (the last only for `ensureProperties`).
 */

export interface HubSpotClientOptions {
  readonly token: string;
  /** Property names this client may write. Anything else is refused before sending. */
  readonly writableProperties: ReadonlySet<string>;
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  /** Retries on 429 and 5xx. Default 3. */
  readonly maxRetries?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly timeoutMs?: number;
}

export interface PropertyDefinition {
  readonly property: string;
  readonly label: string;
  readonly description: string;
  readonly type: string;
  readonly fieldType: string;
  readonly options?: readonly string[];
}

export class HubSpotError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly category: string | null = null,
    readonly correlationId: string | null = null,
  ) {
    super(message);
    this.name = 'HubSpotError';
  }
}

export class HubSpotScopeError extends Error {
  constructor(readonly properties: readonly string[]) {
    super(`HubSpot client refuses to write properties outside its allowlist: ${properties.join(', ')}`);
    this.name = 'HubSpotScopeError';
  }
}

export interface CompanyReadResult {
  readonly found: Map<string, Record<string, string | null>>;
  readonly missing: string[];
}

export interface CompanyUpdateResult {
  readonly updated: string[];
  readonly failed: { id: string; message: string }[];
}

export interface HubSpotClient {
  readCompanies(ids: readonly string[], properties: readonly string[]): Promise<CompanyReadResult>;
  updateCompanies(inputs: readonly { id: string; properties: Record<string, string> }[]): Promise<CompanyUpdateResult>;
  ensureProperties(group: { name: string; label: string }, defs: readonly PropertyDefinition[]): Promise<{ created: string[]; existing: string[] }>;
}

const BATCH = 100;

interface BatchError {
  readonly category?: string;
  readonly message?: string;
  readonly context?: { ids?: string[] };
}
interface BatchResponse {
  /** v3 returns ids as strings; normalised with String() in case a number slips through. */
  readonly results?: { id: string | number; properties?: Record<string, string | null> }[];
  readonly errors?: BatchError[];
}

const chunk = <T>(xs: readonly T[], n: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
};

export function createHubSpotClient(opts: HubSpotClientOptions): HubSpotClient {
  if (!opts.token) throw new Error('HubSpot token is required');
  const base = (opts.baseUrl ?? 'https://api.hubapi.com').replace(/\/$/, '');
  const doFetch = opts.fetch ?? fetch;
  const maxRetries = opts.maxRetries ?? 3;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeoutMs = opts.timeoutMs ?? 15_000;

  async function call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    for (let attempt = 0; ; attempt++) {
      const res = await doFetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${opts.token}`,
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? null : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let json: unknown = null;
      try { json = text ? JSON.parse(text) as unknown : null; } catch { json = null; }

      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && attempt < maxRetries) {
        const after = Number(res.headers.get('retry-after'));
        await sleep(Number.isFinite(after) && after > 0 ? after * 1000 : 500 * 2 ** attempt);
        continue;
      }
      if (res.status >= 400 && res.status !== 404) {
        const j = (json ?? {}) as { message?: string; category?: string; correlationId?: string };
        throw new HubSpotError(j.message ?? `HubSpot ${method} ${path} failed with ${res.status}`,
          res.status, j.category ?? null, j.correlationId ?? null);
      }
      return { status: res.status, json };
    }
  }

  const idsFromErrors = (errors: readonly BatchError[] | undefined, category?: string): string[] =>
    (errors ?? []).filter((e) => !category || e.category === category).flatMap((e) => e.context?.ids ?? []);

  return {
    async readCompanies(ids, properties) {
      const found = new Map<string, Record<string, string | null>>();
      const missing: string[] = [];
      for (const part of chunk([...new Set(ids)], BATCH)) {
        const { status, json } = await call('POST', '/crm/v3/objects/companies/batch/read', {
          properties: [...properties],
          inputs: part.map((id) => ({ id })),
        });
        if (status === 404) { missing.push(...part); continue; }
        const r = (json ?? {}) as BatchResponse;
        for (const c of r.results ?? []) found.set(String(c.id), c.properties ?? {});
        for (const id of part) if (!found.has(id)) missing.push(id);
      }
      return { found, missing };
    },

    async updateCompanies(inputs) {
      const bad = [...new Set(inputs.flatMap((i) => Object.keys(i.properties)))]
        .filter((p) => !opts.writableProperties.has(p));
      if (bad.length > 0) throw new HubSpotScopeError(bad);

      const updated: string[] = [];
      const failed: { id: string; message: string }[] = [];
      for (const part of chunk(inputs, BATCH)) {
        const { status, json } = await call('POST', '/crm/v3/objects/companies/batch/update', {
          inputs: part.map((i) => ({ id: i.id, properties: i.properties })),
        });
        if (status === 404) {
          for (const i of part) failed.push({ id: i.id, message: 'not found' });
          continue;
        }
        const r = (json ?? {}) as BatchResponse;
        const ok = new Set((r.results ?? []).map((c) => String(c.id)));
        const errIds = new Set(idsFromErrors(r.errors));
        const firstMessage = r.errors?.[0]?.message ?? 'not updated';
        for (const i of part) {
          if (ok.has(i.id) && !errIds.has(i.id)) updated.push(i.id);
          else failed.push({ id: i.id, message: firstMessage });
        }
      }
      return { updated, failed };
    },

    async ensureProperties(group, defs) {
      const bad = defs.map((d) => d.property).filter((p) => !opts.writableProperties.has(p));
      if (bad.length > 0) throw new HubSpotScopeError(bad);

      const g = await call('GET', `/crm/v3/properties/companies/groups/${encodeURIComponent(group.name)}`);
      if (g.status === 404) {
        await call('POST', '/crm/v3/properties/companies/groups', { name: group.name, label: group.label, displayOrder: -1 });
      }
      const created: string[] = [];
      const existing: string[] = [];
      for (const d of defs) {
        const got = await call('GET', `/crm/v3/properties/companies/${encodeURIComponent(d.property)}`);
        if (got.status !== 404) { existing.push(d.property); continue; }
        await call('POST', '/crm/v3/properties/companies', {
          name: d.property, label: d.label, description: d.description,
          type: d.type, fieldType: d.fieldType, groupName: group.name,
          ...(d.options ? { options: d.options.map((o, i) => ({ label: o, value: o, displayOrder: i })) } : {}),
        });
        created.push(d.property);
      }
      return { created, existing };
    },
  };
}
