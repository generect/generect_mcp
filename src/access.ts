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
  'find_phone',
]);

/** Prompts whose procedure runs on the people tools above. Not listed to the same accounts. */
export const PEOPLE_PROMPTS: ReadonlySet<string> = new Set([
  'size_an_audience',
  'build_prospect_list',
  'enrich_my_list',
]);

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
  /** true: no people data; false: people data; null: unknown (lookup failed). */
  leadsOff: boolean | null;
  until: number;
}

// Keys are HMACs under a secret that lives only in this process: the cache holds
// neither an API key nor a digest anyone else could recompute.
const PEPPER = randomBytes(32);
const cache = new Map<string, Entry>();
const pending = new Map<string, Promise<boolean | null>>();

function cacheKey(apiBase: string, authorization: string): string {
  return createHmac('sha256', PEPPER).update(`${apiBase}\n${authorization}`).digest('hex');
}

/** Test seam: forget every cached answer. */
export function resetAccountAccessCache(): void {
  cache.clear();
  pending.clear();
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
  const value = 'leads_off' in me ? me.leads_off : me.data && typeof me.data === 'object' ? me.data.leads_off : undefined;
  if (typeof value === 'boolean') return value;
  // The API leaves the key out while its flag (pro-2499) is off: nobody is covered then.
  if (value === undefined && (typeof me.email === 'string' || typeof me.id !== 'undefined')) return false;
  return null;
}

/**
 * Answers "does this credential get no people data?" with true, false, or null
 * (unknown). One free `GET /api/auth/users/me/` per credential per `ttlMs`;
 * concurrent lists for the same credential share one lookup.
 */
export function createAccountAccess(fetcher: Fetcher, apiBase: string, options: AccessOptions = {}) {
  const ttlMs = options.ttlMs ?? 5 * 60 * 1000;
  const missTtlMs = options.missTtlMs ?? 30 * 1000;
  const timeoutMs = options.timeoutMs ?? 3000;
  const maxEntries = options.maxEntries ?? 5000;
  const now = options.now ?? Date.now;

  async function lookup(authorization: string): Promise<boolean | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const started = Date.now();
    try {
      const res = await fetcher(`${apiBase}/api/auth/users/me/`, {
        method: 'GET',
        headers: {
          Authorization: authorization,
          'User-Agent': `generect-mcp/${VERSION}`,
          'X-Generect-Client': `generect-mcp/${VERSION}`,
        },
        signal: controller.signal,
      });
      if (!res.ok) {
        logAccess({ status: res.status, leads_off: null, ms: Date.now() - started });
        return null;
      }
      const leadsOff = leadsOffFromMe(await res.json());
      logAccess({ status: res.status, leads_off: leadsOff, ms: Date.now() - started });
      return leadsOff;
    } catch (err) {
      logAccess({ status: null, leads_off: null, ms: Date.now() - started, error: String(err) });
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Looks the credential up (cached). Never throws. */
  async function leadsOff(authorization: string): Promise<boolean | null> {
    if (!authorization) return null;
    const key = cacheKey(apiBase, authorization);
    const hit = cache.get(key);
    if (hit && hit.until > now()) return hit.leadsOff;
    let inflight = pending.get(key);
    if (!inflight) {
      inflight = lookup(authorization).finally(() => pending.delete(key));
      pending.set(key, inflight);
    }
    const answer = await inflight;
    if (cache.size >= maxEntries) cache.delete(cache.keys().next().value as string);
    cache.set(key, { leadsOff: answer, until: now() + (answer === null ? missTtlMs : ttlMs) });
    return answer;
  }

  /** The cached answer only, without asking the API: null when nothing fresh is cached. */
  function peek(authorization: string): boolean | null {
    if (!authorization) return null;
    const hit = cache.get(cacheKey(apiBase, authorization));
    return hit && hit.until > now() ? hit.leadsOff : null;
  }

  return { leadsOff, peek };
}

export type AccountAccess = ReturnType<typeof createAccountAccess>;
