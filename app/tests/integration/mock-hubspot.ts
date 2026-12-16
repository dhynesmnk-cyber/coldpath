/**
 * An in-memory stand-in for the parts of HubSpot's CRM v3 API the sync uses.
 *
 * It is a `fetch` implementation, so the real client runs unchanged against it.
 * It is deliberately strict where HubSpot is strict, because a lenient double
 * proves nothing:
 *   - every call needs the bearer token (401 INVALID_AUTHENTICATION otherwise);
 *   - batch/update rejects the WHOLE batch with 400 VALIDATION_ERROR if any
 *     property is undefined on the portal or its value does not fit the type;
 *   - batch/read and batch/update answer 207 with OBJECT_NOT_FOUND for unknown ids;
 *   - values come back as strings, as they do from HubSpot.
 * Every request is logged so tests can assert what was, and was not, sent.
 */

interface PropDef { name: string; type: string; fieldType: string; groupName: string; options?: { value: string }[] }

export interface LoggedRequest { method: string; path: string; body: unknown }

export interface MockHubSpot {
  readonly token: string;
  readonly fetch: typeof fetch;
  readonly requests: LoggedRequest[];
  readonly companies: Map<string, Record<string, string>>;
  readonly properties: Map<string, PropDef>;
  readonly groups: Set<string>;
  /** A person editing a field in the HubSpot UI. */
  humanEdit(companyId: string, property: string, value: string): void;
  /** Answer the next n requests with 429 and this Retry-After (seconds). */
  rateLimitNext(n: number, retryAfterSeconds: number): void;
  writes(): LoggedRequest[];
}

const NATIVE = ['name', 'domain', 'hubspot_owner_id', 'lifecyclestage'];

export function createMockHubSpot(seed: Record<string, Record<string, string>> = {}): MockHubSpot {
  const token = 'pat-test-0000';
  const requests: LoggedRequest[] = [];
  const companies = new Map<string, Record<string, string>>(Object.entries(seed).map(([id, p]) => [id, { ...p }]));
  const properties = new Map<string, PropDef>(NATIVE.map((n) => [n, { name: n, type: 'string', fieldType: 'text', groupName: 'companyinformation' }]));
  const groups = new Set<string>(['companyinformation']);
  let limited = 0;
  let retryAfter = 1;

  const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
    new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

  const valid = (def: PropDef, v: string): boolean => {
    if (v === '') return true;
    if (def.type === 'number') return /^-?\d+(\.\d+)?$/.test(v);
    if (def.type === 'date') return /^\d{4}-\d{2}-\d{2}$/.test(v);
    if (def.type === 'enumeration') return (def.options ?? []).some((o) => o.value === v);
    return true;
  };

  const notFound = (ids: string[]) => ({
    status: 'error', category: 'OBJECT_NOT_FOUND',
    message: 'Could not get some COMPANY objects, they may be deleted or not exist. Check that ids are valid.',
    context: { ids },
  });

  const handler = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    await Promise.resolve();
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    requests.push({ method, path: url.pathname, body });

    const headers = new Headers(init?.headers);
    if (headers.get('authorization') !== `Bearer ${token}`) {
      return json(401, { status: 'error', category: 'INVALID_AUTHENTICATION', message: 'Authentication credentials not found.' });
    }
    if (limited > 0) {
      limited--;
      return json(429, { status: 'error', category: 'RATE_LIMITS', message: 'You have reached your secondly limit.' },
        { 'retry-after': String(retryAfter) });
    }

    const p = url.pathname;
    if (method === 'POST' && p === '/crm/v3/objects/companies/batch/read') {
      const b = body as { properties: string[]; inputs: { id: string }[] };
      const results = b.inputs.filter((i) => companies.has(i.id)).map((i) => {
        const c = companies.get(i.id) ?? {};
        const props: Record<string, string | null> = { hs_object_id: i.id };
        for (const k of b.properties) props[k] = c[k] ?? null;
        return { id: i.id, properties: props, archived: false };
      });
      const missing = b.inputs.map((i) => i.id).filter((id) => !companies.has(id));
      return missing.length > 0
        ? json(207, { status: 'COMPLETE', results, numErrors: 1, errors: [notFound(missing)] })
        : json(200, { status: 'COMPLETE', results });
    }
    if (method === 'POST' && p === '/crm/v3/objects/companies/batch/update') {
      const b = body as { inputs: { id: string; properties: Record<string, string> }[] };
      for (const i of b.inputs) {
        for (const [k, v] of Object.entries(i.properties)) {
          const def = properties.get(k);
          if (!def || !valid(def, v)) {
            return json(400, { status: 'error', category: 'VALIDATION_ERROR', message: 'Property values were not valid',
              errors: [{ message: def ? `${v} is not a valid ${def.type} for ${k}` : `Property "${k}" does not exist`, code: def ? 'INVALID_OPTION' : 'PROPERTY_DOESNT_EXIST' }] });
          }
        }
      }
      const results = [];
      const missing: string[] = [];
      for (const i of b.inputs) {
        const c = companies.get(i.id);
        if (!c) { missing.push(i.id); continue; }
        Object.assign(c, i.properties);
        results.push({ id: i.id, properties: { ...c }, archived: false });
      }
      return missing.length > 0
        ? json(207, { status: 'COMPLETE', results, numErrors: 1, errors: [notFound(missing)] })
        : json(200, { status: 'COMPLETE', results });
    }
    let m = /^\/crm\/v3\/properties\/companies\/groups\/([^/]+)$/.exec(p);
    if (method === 'GET' && m) {
      const name = decodeURIComponent(m[1] ?? '');
      return groups.has(name) ? json(200, { name, label: name }) : json(404, { status: 'error', category: 'OBJECT_NOT_FOUND', message: 'group not found' });
    }
    if (method === 'POST' && p === '/crm/v3/properties/companies/groups') {
      const b = body as { name: string };
      if (groups.has(b.name)) return json(409, { status: 'error', category: 'CONFLICT', message: 'group exists' });
      groups.add(b.name);
      return json(201, b);
    }
    m = /^\/crm\/v3\/properties\/companies\/([^/]+)$/.exec(p);
    if (method === 'GET' && m) {
      const def = properties.get(decodeURIComponent(m[1] ?? ''));
      return def ? json(200, def) : json(404, { status: 'error', category: 'OBJECT_NOT_FOUND', message: 'property not found' });
    }
    if (method === 'POST' && p === '/crm/v3/properties/companies') {
      const b = body as PropDef;
      if (properties.has(b.name)) return json(409, { status: 'error', category: 'CONFLICT', message: 'property exists' });
      if (!groups.has(b.groupName)) return json(400, { status: 'error', category: 'VALIDATION_ERROR', message: 'group does not exist' });
      properties.set(b.name, b);
      return json(201, b);
    }
    return json(404, { status: 'error', category: 'OBJECT_NOT_FOUND', message: `no route ${method} ${p}` });
  };

  return {
    token,
    fetch: handler,
    requests,
    companies,
    properties,
    groups,
    humanEdit(id, property, value) {
      const c = companies.get(id);
      if (!c) throw new Error(`no company ${id}`);
      c[property] = value;
    },
    rateLimitNext(n, s) { limited = n; retryAfter = s; },
    writes: () => requests.filter((r) => r.path.endsWith('/batch/update')),
  };
}
