import { createHmac, randomBytes } from 'node:crypto';
import { VERSION } from './version.js';

// ---------------------------------------------------------------------------
// What the calling account may use (PRO-2526)
// ---------------------------------------------------------------------------
// Since 19.12.2026 an account outside the paid-2026-11 freeze gets no people data
// (api_parser PRO-2499, `legal.leads_off`): companies, a work email from a first
// name, a last name and a company domain, and email verification. The API refuses
// everything else with HTTP 403 `{"code":"leads_off"}`, and `GET
// /api/auth/users/me/` says `leads_off: true` for such an account.
//
// An MCP host has no "greyed out" tool: a listed tool is one the model will call.
// So tools/list asks the API once per credential (free, cached) and leaves out the
// people tools for a covered account. When that question cannot be answered the
// list stays whole: the API still refuses every people call on its own.

/** Tools that return people data. Not listed to an account the API marks `leads_off`. */
export const PEOPLE_TOOLS: ReadonlySet<string> = new Set([
  'count_leads',
  'search_leads',
  'preview_leads',
  'enrich_lead',
  'get_lead_by_url',
  'normalize_profile_url',
  'resolve_profile',
]);

/** Prompts whose procedure runs on the people tools above. Not listed to the same accounts. */
export const PEOPLE_PROMPTS: ReadonlySet<string> = new Set([
  'size_an_audience',
  'build_prospect_list',
  'enrich_my_list',
]);

/**
 * Not listed to an account of the new product (no people data) that has ai_company_search (PVP-96): asked for
 * "logistics companies in Spain", a model took the filters in four requests of ten, and the person got rows without
 * a website or a reason. An account with people data keeps the tool: its people have work built on it.
 */
export const REPLACED_BY_AI_SEARCH: ReadonlySet<string> = new Set(['search_companies']);

/** Prompts whose procedure runs on ai_company_search. Listed to the accounts that have it. */
export const AI_SEARCH_PROMPTS: ReadonlySet<string> = new Set(['find_companies', 'find_my_customers']);

/** The API's own words for a covered account (api_parser legal/leads_off.py MESSAGE). */
export const LEADS_OFF_MESSAGE =
  'People data is not available on this account. You can search and enrich companies, and find or verify a work email from a first name, a last name and a company domain.';

export const LEADS_OFF_CODE = 'leads_off';

type Fetcher = typeof fetch;

export interface AccessOptions {
  /** How long an answer is reused. 5 minutes: a switch flipped in the admin shows up within that. */
  ttlMs?: number;
  /** How long a failed lookup is remembered, so a broken API is not asked on every list. */
  missTtlMs?: number;
  /** The list waits at most this long for the answer, once per credential. */
  timeoutMs?: number;
  maxEntries?: number;
  now?: () => number;
}

interface Entry {
  /** The account's yes or no; null: unknown (lookup failed). */
  answer: boolean | null;
  until: number;
}

// Keys are HMACs under a secret that lives only in this process: the cache holds
// neither an API key nor a digest anyone else could recompute.
const PEPPER = randomBytes(32);
const cache = new Map<string, Entry>();
const pending = new Map<string, Promise<boolean | null>>();
/** The APIs without DESCRIPTION_SEARCH_ACCESS_PATH when last asked, and until when they are not asked for it again. */
const withoutAccessPath = new Map<string, number>();

function cacheKey(question: string, apiBase: string, authorization: string): string {
  return createHmac('sha256', PEPPER).update(`${question}\n${apiBase}\n${authorization}`).digest('hex');
}

/** Test seam: forget every cached answer. */
export function resetAccountAccessCache(): void {
  cache.clear();
  pending.clear();
  withoutAccessPath.clear();
}

function logAccess(data: Record<string, unknown>) {
  if (process.env.MCP_LOG === '0' || process.env.MCP_LOG === 'false') return;
  try {
    console.error(JSON.stringify({ ts: new Date().toISOString(), event: 'account_access', ...data }));
  } catch {
    /* logging never breaks a request */
  }
}

/** `leads_off` from a users/me answer: true or false, or null when the answer is not one. */
export function leadsOffFromMe(body: unknown): boolean | null {
  if (!body || typeof body !== 'object') return null;
  const me = body as Record<string, any>;
  const value =
    'leads_off' in me ? me.leads_off : me.data && typeof me.data === 'object' ? me.data.leads_off : undefined;
  if (typeof value === 'boolean') return value;
  // The API leaves the key out while its flag (pro-2499) is off: nobody is covered then.
  if (value === undefined && (typeof me.email === 'string' || typeof me.id !== 'undefined')) return false;
  return null;
}

/** What a question found out: the account's yes, no or unknown, and the HTTP status it came from. */
interface Found {
  status: number;
  answer: boolean | null;
}

/**
 * One free lookup per credential per `ttlMs` that answers a yes/no question about its
 * account with true, false, or null (unknown). Concurrent lists for the same
 * credential share one lookup.
 */
function createQuestion(
  field: string,
  /** Asks with a GET, or with a second one, all within `timeoutMs`. */
  find: (get: (path: string) => Promise<Response>) => Promise<Found>,
  fetcher: Fetcher,
  apiBase: string,
  options: AccessOptions,
) {
  const ttlMs = options.ttlMs ?? 5 * 60 * 1000;
  const missTtlMs = options.missTtlMs ?? 30 * 1000;
  const timeoutMs = options.timeoutMs ?? 3000;
  const maxEntries = options.maxEntries ?? 5000;
  const now = options.now ?? Date.now;

  async function lookup(authorization: string): Promise<boolean | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const started = Date.now();
    const get = (path: string) =>
      fetcher(`${apiBase}${path}`, {
        method: 'GET',
        headers: {
          Authorization: authorization,
          'User-Agent': `generect-mcp/${VERSION}`,
          'X-Generect-Client': `generect-mcp/${VERSION}`,
        },
        signal: controller.signal,
      });
    try {
      const { status, answer } = await find(get);
      logAccess({ status, [field]: answer, ms: Date.now() - started });
      return answer;
    } catch (err) {
      logAccess({ status: null, [field]: null, ms: Date.now() - started, error: String(err) });
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Looks the credential up (cached). Never throws. */
  async function ask(authorization: string): Promise<boolean | null> {
    if (!authorization) return null;
    const key = cacheKey(field, apiBase, authorization);
    const hit = cache.get(key);
    if (hit && hit.until > now()) return hit.answer;
    let inflight = pending.get(key);
    if (!inflight) {
      inflight = lookup(authorization).finally(() => pending.delete(key));
      pending.set(key, inflight);
    }
    const answer = await inflight;
    if (cache.size >= maxEntries) cache.delete(cache.keys().next().value as string);
    cache.set(key, { answer, until: now() + (answer === null ? missTtlMs : ttlMs) });
    return answer;
  }

  /** The cached answer only, without asking the API: null when nothing fresh is cached. */
  function peek(authorization: string): boolean | null {
    if (!authorization) return null;
    const hit = cache.get(cacheKey(field, apiBase, authorization));
    return hit && hit.until > now() ? hit.answer : null;
  }

  return { ask, peek };
}

/** "Does this credential get no people data?", from `GET /api/auth/users/me/`. */
export function createAccountAccess(fetcher: Fetcher, apiBase: string, options: AccessOptions = {}) {
  const { ask, peek } = createQuestion(
    'leads_off',
    async get => {
      const res = await get('/api/auth/users/me/');
      return { status: res.status, answer: res.ok ? leadsOffFromMe(await res.json()) : null };
    },
    fetcher,
    apiBase,
    options,
  );
  return { leadsOff: ask, peek };
}

export type AccountAccess = ReturnType<typeof createAccountAccess>;

// ---------------------------------------------------------------------------
// Tools for chosen accounts (PVP-20)
// ---------------------------------------------------------------------------
// The API opens the company search by description account by account. The tool is
// listed only to an account that has it, and unlike the people tools an unknown
// answer hides it.

export const DESCRIPTION_SEARCH_PATH = '/api/v1/search/ai/companies/';
/** 200 `{"data": {"available": true | false}}` (PVP-87). */
export const DESCRIPTION_SEARCH_ACCESS_PATH = `${DESCRIPTION_SEARCH_PATH}access/`;

/**
 * Listed only to an account the API opened them for.
 *
 * The name was measured (22.12.2026) on 16 requests that describe companies in words, by the tool an
 * agent calls first: `ai_company_search` was right every time on a small and on a large model. Named
 * `find_companies_by_description`, with the same description, the small one went to count_companies
 * once in six.
 */
export const CHOSEN_ACCOUNT_TOOLS: ReadonlySet<string> = new Set(['ai_company_search']);

const ASK_FOR_THE_PATH_AGAIN_MS = 60 * 60 * 1000;

/**
 * "Is the company search by description open for this credential?"
 *
 * Until 0.19.1 the question was a GET of the search itself, a POST: 405 to an account that has it, 404 to the rest.
 * It worked, and left an error in the request log of every client that connected (PVP-87): 250 a day, most of the
 * errors of this server. The access path answers 200 to both.
 *
 * An API without that path, or with its flag `pvp-87` off, answers it 404 to everybody. It is then asked the old way,
 * and for the path once an hour: with every account, that would be two errors where there was one.
 */
export function createDescriptionSearchAccess(fetcher: Fetcher, apiBase: string, options: AccessOptions = {}) {
  const now = options.now ?? Date.now;
  const { ask } = createQuestion(
    'description_search',
    async get => {
      if ((withoutAccessPath.get(apiBase) ?? 0) <= now()) {
        const res = await get(DESCRIPTION_SEARCH_ACCESS_PATH);
        if (res.status !== 404) {
          const available = res.ok ? ((await res.json()) as any)?.data?.available : null;
          return { status: res.status, answer: typeof available === 'boolean' ? available : null };
        }
        withoutAccessPath.set(apiBase, now() + ASK_FOR_THE_PATH_AGAIN_MS);
      }
      const { status } = await get(DESCRIPTION_SEARCH_PATH);
      return { status, answer: status === 405 ? true : status === 404 ? false : null };
    },
    fetcher,
    apiBase,
    options,
  );
  return { isOpen: ask };
}
