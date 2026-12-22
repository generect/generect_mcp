// Usage analytics for the hosted server: PostHog MCP Analytics (`@posthog/mcp`).
//
// What it is for: which tools agents call, from which client, how often they fail
// and how long they take, per account, so the agent channel can be improved from
// real use. It runs only in the hosted HTTP server, and only when the operator sets
// MCP_POSTHOG_TOKEN. The stdio server and the npm package never load it, so a user
// running `npx generect-ultimate-mcp` sends nothing anywhere.
//
// What it never does:
//   - It adds nothing to the tool surface. `context`, `llm_model` and
//     `conversation_id` (the SDK's default extra arguments), `get_more_tools` and
//     `send_feedback` are all off, so `tools/list` and every tool result are the
//     same with analytics on or off. The Claude and ChatGPT directories check that
//     each parameter is needed by the tool itself, and Anthropic's policy forbids
//     collecting conversation data "even for logging purposes".
//   - It never sends tool results (`captureResponses: false`): they hold the names,
//     emails and phones of the people a customer looks up.
//   - Tool arguments leave only through the per-tool allow-list below: search
//     filters such as job titles, industries and locations. Names, emails, profile
//     and Sales Navigator links, lead ids, company names and domains, webhook URLs
//     and secrets, and the rows of a bulk job are dropped. A tool missing from the
//     list sends no arguments at all.
//   - Error text is kept only for the search, count and account tools, and any
//     argument value that is not on their allow-list (a company name, an excluded
//     person) is cut out of it, as are email addresses. For every other tool an
//     error is still counted, without text. No `$exception` events: they would
//     carry the same text past this filter.
//   - It creates no person profiles (`process_person_profile: false`, as the
//     mcp-usage sync into the same project does): the project counts sign-ups from
//     its persons, and MCP calls must not add to them.
//
// Who made a call: the account's email, read once per API key from /accounts/me/
// (free, and excluded from the C2 MCP metric) and cached; the frontend identifies
// people by the same email, so MCP calls line up with the rest of the funnel.
//
// The SDK and posthog-node need Node >= 22.22. On an older Node, or without the
// packages (they are optional peer dependencies, installed in dev and by the
// production `npm ci`, never for npm users), the server starts as before and logs
// why analytics is off.

import { createHmac, randomBytes } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/server';
import { requestHeader } from './context.js';
import { parseAuthHeader } from './auth/parse.js';
import { verifyAccessToken, extractApiToken } from './auth/jwt.js';
import { toApiKey, toAuthHeader } from './auth/credential.js';
import { VERSION } from './version.js';

type Fetcher = typeof fetch;

export const MIN_NODE = '22.22.0';
export const DEFAULT_HOST = 'https://eu.i.posthog.com';
const INTERNAL_DOMAINS = ['@generect.com', '@assoonas.ai'];

// Filters of the lead tools whose values are kept: they describe an audience,
// not a person or a target account. Deliberately absent: exclude_names,
// exclude_ids, company_name, company_link, company_id, past_company_names,
// linkedin_filter_link (a Sales Navigator URL), company_filters (filtered apart).
const LEAD_FILTERS = [
  'job_titles',
  'job_title',
  'exclude_title_keywords',
  'seniorities',
  'functions',
  'personas',
  'keywords',
  'lead_industries',
  'locations',
  'exclude_locations',
  'company_locations',
  'exclude_company_locations',
  'company_industries',
  'exclude_company_industries',
  'company_headcounts',
  'exclude_company_headcounts',
  'company_types',
  'years_in_position',
  'years_in_company',
  'changed_jobs',
  'posted_on_linkedin',
  'without_company',
  'filter_empty_vars',
  'strict',
  'allow_unlisted_values',
] as const;

// Company filters whose values are kept. Absent: company_names, exclude_domains,
// exclude_ids, linkedins_links (the customer's target list).
const COMPANY_FILTERS = [
  'industries',
  'exclude_industries',
  'sub_industries',
  'headcounts',
  'locations',
  'exclude_locations',
  'company_types',
  'keywords',
  'technologies',
  'num_of_followers',
  'revenues_range',
  'department_headcount',
  'headcount_growth',
  'hiring_on_linkedin',
  'allow_unlisted_values',
] as const;

const PAGING = ['mode', 'detail', 'compact', 'count_only', 'limit_by', 'offset_by', 'limit', 'offset', 'timeout_ms'];
const SPEND = ['confirm_spend_usd', 'get_max_leads', 'get_max_companies', 'fallback_from_leads'];

/** Per tool, the argument names whose values may reach PostHog. Other tools send none. */
export const PARAMS_KEPT: Readonly<Record<string, readonly string[]>> = {
  count_leads: [...LEAD_FILTERS, 'company_filters', ...PAGING, ...SPEND],
  preview_leads: [...LEAD_FILTERS, 'company_filters', ...PAGING, ...SPEND],
  search_leads: [...LEAD_FILTERS, 'company_filters', ...PAGING, ...SPEND],
  count_companies: [...COMPANY_FILTERS, ...PAGING, ...SPEND],
  search_companies: [...COMPANY_FILTERS, ...PAGING, ...SPEND],
  // never `query` or `filters`: the person's own words
  find_companies_by_description: ['limit_by', 'offset_by', 'check_websites', 'timeout_ms'],
  get_balance: ['include_transactions', 'include_prices', 'include_usage', 'include_token_analytics', 'timeout_ms'],
  health: ['check_credential', 'timeout_ms'],
  get_bulk_job: ['job_type', 'wait_seconds', 'timeout_ms'],
  start_bulk_job: ['job_type', 'mode', 'timeout_ms', 'confirm_spend_usd'],
  enrich_company: ['mode', 'compact', 'timeout_ms'],
  enrich_lead: ['mode', 'compact', 'timeout_ms'],
  normalize_profile_url: ['compact', 'timeout_ms'],
  resolve_profile: ['compact', 'timeout_ms'],
  get_lead_by_url: ['comments', 'posts', 'people_also_viewed', 'inexact_company', 'mode', 'compact', 'timeout_ms'],
  generate_email: ['timeout_ms'],
  validate_email: ['timeout_ms'],
  find_phone: ['timeout_ms'],
  list_webhooks: ['timeout_ms'],
  create_webhook: ['events', 'timeout_ms'],
  update_webhook: ['events', 'timeout_ms'],
  delete_webhook: ['timeout_ms'],
  test_webhook: ['timeout_ms'],
};

/** Tools whose failure text may reach PostHog, after scrubText(): their kept arguments carry no personal data. */
export const ERROR_TEXT_KEPT: ReadonlySet<string> = new Set([
  'count_leads',
  'preview_leads',
  'search_leads',
  'count_companies',
  'search_companies',
  'get_balance',
  'health',
  'get_bulk_job',
  'list_webhooks',
]);

const MAX_ITEMS = 50;
const MAX_STRING = 200;

function bounded(value: unknown): unknown {
  if (typeof value === 'string') return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map(bounded);
  if (value && typeof value === 'object') return undefined; // nested objects only where named below
  return value;
}

function pick(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (!(key in source)) continue;
    if (key === 'company_filters') {
      const nested = source[key];
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        const kept = pick(nested as Record<string, unknown>, COMPANY_FILTERS);
        if (Object.keys(kept).length) out[key] = kept;
      }
      continue;
    }
    const value = bounded(source[key]);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** The arguments of one call that may be sent, or undefined when none may. */
export function keepParameters(tool: unknown, params: unknown): Record<string, unknown> | undefined {
  if (typeof tool !== 'string') return undefined;
  const allowed = PARAMS_KEPT[tool];
  if (!allowed) return undefined;
  let source = params;
  if (typeof source === 'string') {
    try {
      source = JSON.parse(source);
    } catch {
      return undefined;
    }
  }
  if (!source || typeof source !== 'object' || Array.isArray(source)) return undefined;
  const kept = pick(source as Record<string, unknown>, allowed);
  return Object.keys(kept).length ? kept : undefined;
}

// What each tool is used for, in the words a person would use. Inferred intent is
// this job plus the audience filters, built on our side from the arguments: the
// agent is never asked to describe the user's request.
const TOOL_JOB: Readonly<Record<string, string>> = {
  count_leads: 'size an audience of people',
  preview_leads: 'preview people in an audience',
  search_leads: 'pull people for an audience',
  count_companies: 'size a list of companies',
  search_companies: 'pull companies for a list',
  find_companies_by_description: 'find companies by a description',
  enrich_company: "get a company's full profile",
  enrich_lead: "get a person's full profile",
  get_lead_by_url: "get a person's profile from a link",
  normalize_profile_url: 'normalize profile links',
  resolve_profile: 'normalize profile links',
  generate_email: "find a person's work email",
  validate_email: 'check that emails are deliverable',
  find_phone: "find a person's phone number",
  start_bulk_job: 'start a bulk job',
  get_bulk_job: 'check a bulk job',
  get_balance: 'check balance and prices',
  health: 'check the connection',
  list_webhooks: 'list webhooks',
  create_webhook: 'create a webhook',
  update_webhook: 'change a webhook',
  delete_webhook: 'delete a webhook',
  test_webhook: 'test a webhook',
};

const DESCRIPTIVE = [
  'job_titles',
  'job_title',
  'seniorities',
  'functions',
  'personas',
  'keywords',
  'lead_industries',
  'company_industries',
  'industries',
  'sub_industries',
  'technologies',
  'locations',
  'company_locations',
  'company_headcounts',
  'headcounts',
  'company_types',
  'revenues_range',
];

function describe(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts = value.filter(v => typeof v === 'string' || typeof v === 'number').slice(0, 5);
    if (!parts.length) return undefined;
    return parts.join(', ') + (value.length > parts.length ? ', …' : '');
  }
  return undefined;
}

/** `$mcp_intent` for a call, built from the tool and its kept audience filters only. */
export function inferIntent(tool: unknown, args: unknown): string | null {
  if (typeof tool !== 'string') return null;
  const job = TOOL_JOB[tool];
  if (!job) return null;
  const kept = keepParameters(tool, args) ?? {};
  const scope = { ...kept, ...((kept.company_filters as Record<string, unknown>) ?? {}) };
  const details: string[] = [];
  for (const key of DESCRIPTIVE) {
    const text = describe(scope[key]);
    if (text) details.push(`${key.replace(/_/g, ' ')}: ${text}`);
  }
  const intent = details.length ? `${job}; ${details.join('; ')}` : job;
  return intent.length > 400 ? `${intent.slice(0, 400)}…` : intent;
}

function stringLeaves(value: unknown, out: Set<string>, depth = 0): Set<string> {
  if (depth > 8) return out;
  if (typeof value === 'string') out.add(value);
  else if (Array.isArray(value)) value.slice(0, 200).forEach(v => stringLeaves(v, out, depth + 1));
  else if (value && typeof value === 'object') Object.values(value).forEach(v => stringLeaves(v, out, depth + 1));
  return out;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/**
 * Error text of a kept tool, minus every argument value that was not kept (an
 * API error can echo any of them) and any email address.
 */
export function scrubText(text: string, original: unknown, kept: unknown): string {
  if (typeof original === 'string') {
    try {
      original = JSON.parse(original);
    } catch {
      /* a plain string: scrubbed as one value */
    }
  }
  const allowed = stringLeaves(kept, new Set());
  const dropped = [...stringLeaves(original, new Set())]
    .filter(v => v.trim().length >= 3 && !allowed.has(v))
    .sort((a, b) => b.length - a.length);
  let out = text;
  for (const value of dropped) out = out.split(value).join('[redacted]');
  return out.replace(EMAIL, '[redacted email]');
}

/**
 * The tool arguments inside `$mcp_parameters`. The SDK (1.15) records the whole
 * JSON-RPC request there, `{ request: { id, jsonrpc, method, params: { name,
 * arguments, _meta } } }`, and a client's `_meta` can carry data about the user
 * (ChatGPT sends a location and a locale), so only `arguments` is read. A custom
 * dispatcher would pass the bare arguments, which are taken as they are.
 */
export function argumentsOf(parameters: unknown): unknown {
  let value = parameters;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  const request = value && typeof value === 'object' ? (value as Record<string, any>).request : undefined;
  if (request && typeof request === 'object') return request.params?.arguments;
  return value;
}

type CaptureEvent = { event?: string; distinct_id?: string; properties?: Record<string, unknown> } & Record<
  string,
  unknown
>;

/**
 * The last word on every event before it leaves the process: drops `$exception`
 * events, arguments a tool may not send and any result, keeps error text only for
 * ERROR_TEXT_KEPT tools (scrubbed), and marks calls from our own team.
 */
export function privacyFilter<E extends CaptureEvent>(event: E): E | null {
  // Off in instrument() as well; this is the second lock.
  if (event.event === '$exception') return null;
  const props = (event.properties ?? {}) as Record<string, unknown>;
  const tool = typeof props.$mcp_tool_name === 'string' ? props.$mcp_tool_name : undefined;

  const args = '$mcp_parameters' in props ? argumentsOf(props.$mcp_parameters) : undefined;
  const kept = keepParameters(tool, args);
  // Rebuilt rather than edited, so nothing else of the request (its _meta) survives.
  if (kept) props.$mcp_parameters = { request: { method: 'tools/call', params: { name: tool, arguments: kept } } };
  else delete props.$mcp_parameters;
  delete props.$mcp_response;
  delete props.$mcp_input_requests;

  if (typeof props.$mcp_error_message === 'string' && tool && ERROR_TEXT_KEPT.has(tool)) {
    props.$mcp_error_message = scrubText(props.$mcp_error_message, args, kept);
  } else {
    delete props.$mcp_error_message;
  }

  const id = typeof event.distinct_id === 'string' ? event.distinct_id : '';
  if (id.includes('@')) props.is_internal = INTERNAL_DOMAINS.some(domain => id.endsWith(domain));
  event.properties = props;
  return event;
}

/** True when this Node satisfies the SDK's engines field (>= 22.22.0). */
export function nodeSupports(version: string = process.versions.node): boolean {
  const [major, minor, patch] = version.split('.').map(n => Number.parseInt(n, 10) || 0);
  const [wantMajor, wantMinor, wantPatch] = MIN_NODE.split('.').map(Number);
  if (major !== wantMajor) return major > wantMajor;
  if (minor !== wantMinor) return minor > wantMinor;
  return patch >= wantPatch;
}

// Cache keys of API keys are HMACs under a secret that lives only in this process,
// so the cache holds neither a key nor a digest anyone else could recompute.
const CACHE_PEPPER = randomBytes(32);
const fingerprint = (apiKey: string) => createHmac('sha256', CACHE_PEPPER).update(apiKey).digest('hex');

/**
 * The API key behind a request, and the key its identity is cached under. An OAuth
 * access token is cached by its grant: `sub` is a random id minted per grant and
 * kept across refreshes, always with the same API key, so no secret is processed.
 * A bare API key is cached by its fingerprint.
 */
async function credentialOf(extra: unknown): Promise<{ apiKey: string; cacheKey: string } | null> {
  const parsed = parseAuthHeader(requestHeader(extra, 'authorization'));
  if (!parsed) return null;
  if (parsed.kind === 'token') {
    const apiKey = toApiKey(parsed.apiKey);
    return apiKey ? { apiKey, cacheKey: `key:${fingerprint(apiKey)}` } : null;
  }
  const payload = await verifyAccessToken(parsed.jwt);
  if (!payload) return null;
  try {
    const apiKey = toApiKey(extractApiToken(payload));
    if (!apiKey) return null;
    return { apiKey, cacheKey: payload.sub ? `grant:${payload.sub}` : `key:${fingerprint(apiKey)}` };
  } catch {
    return null;
  }
}

export interface IdentityOptions {
  /** How long a found email is reused. */
  ttlMs?: number;
  /** How long a failed lookup is remembered, so a bad key is not looked up on every call. */
  missTtlMs?: number;
  /** Lookup timeout; the call it belongs to waits at most this long, once per key. */
  timeoutMs?: number;
  maxEntries?: number;
  now?: () => number;
}

/**
 * Maps a request to `{ distinctId: <account email> }`. One /accounts/me/ call per
 * credential per `ttlMs` (see credentialOf; the key itself is never stored).
 */
export function createIdentityResolver(fetcher: Fetcher, apiBase: string, options: IdentityOptions = {}) {
  const ttlMs = options.ttlMs ?? 6 * 60 * 60 * 1000;
  const missTtlMs = options.missTtlMs ?? 5 * 60 * 1000;
  const timeoutMs = options.timeoutMs ?? 2000;
  const maxEntries = options.maxEntries ?? 5000;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { email: string | null; until: number }>();
  const pending = new Map<string, Promise<string | null>>();

  async function lookup(apiKey: string): Promise<string | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetcher(`${apiBase}/api/v1/accounts/me/`, {
        method: 'GET',
        headers: {
          Authorization: toAuthHeader(apiKey),
          'User-Agent': `generect-mcp/${VERSION}`,
          'X-Generect-Client': `generect-mcp/${VERSION}`,
        },
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const body: any = await res.json();
      const email = typeof body?.data?.email === 'string' ? body.data.email.trim().toLowerCase() : '';
      return email || null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  return async function identify(_request: unknown, extra?: unknown): Promise<{ distinctId: string } | null> {
    const credential = await credentialOf(extra);
    if (!credential) return null;
    const hash = credential.cacheKey;
    const hit = cache.get(hash);
    if (hit && hit.until > now()) return hit.email ? { distinctId: hit.email } : null;

    let inflight = pending.get(hash);
    if (!inflight) {
      inflight = lookup(credential.apiKey).finally(() => pending.delete(hash));
      pending.set(hash, inflight);
    }
    const email = await inflight;
    if (cache.size >= maxEntries) cache.delete(cache.keys().next().value as string);
    cache.set(hash, { email, until: now() + (email ? ttlMs : missTtlMs) });
    return email ? { distinctId: email } : null;
  };
}

export interface Analytics {
  /** Instruments one server instance; a no-op when it cannot. */
  instrument(server: McpServer): void;
  /** Sends what is queued; call before the process exits. */
  shutdown(): Promise<void>;
}

export interface LoadOptions {
  env?: NodeJS.ProcessEnv;
  fetcher?: Fetcher;
  apiBase?: string;
  nodeVersion?: string;
  /** Loads `@posthog/mcp`; tests replace it. */
  importSdk?: () => Promise<any>;
  /** Extra posthog-node client options (tests flush every event at once). */
  clientOptions?: Record<string, unknown>;
  identity?: IdentityOptions;
  log?: (entry: Record<string, unknown>) => void;
}

// @posthog/mcp hands every message to one logger: its real trouble ("Warning: ...", "WARN: ...",
// "Failed to ...", anything with "error", "threw" or "compatibility") and routine chatter ("Captured PostHog event ..." on every
// call, "Successfully set up listener ..." on every session, "already processed, skipping"). The
// chatter came to ~30% of the lines in the pm2 log within minutes of turning analytics on (13.12.2026).
// Keep the trouble as warnings; the rest only with MCP_ANALYTICS_DEBUG=1. Checked against all 58
// logger messages of @posthog/mcp 1.15.0, and a test re-checks the installed SDK on every run.
const SDK_TROUBLE = /^(warning|warn)\b|^failed\b|\b(error|threw|compatibility)\b/i;

function isOn(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test((value ?? '').trim());
}

/** The logger given to @posthog/mcp: SDK trouble as warnings, chatter dropped unless debugging. */
export function sdkLogger(log: (entry: Record<string, unknown>) => void, debug = false) {
  return (message: string) => {
    if (debug) log({ status: 'debug', message });
    else if (SDK_TROUBLE.test(message)) log({ status: 'warning', message });
  };
}

function defaultLog(entry: Record<string, unknown>) {
  console.error(JSON.stringify({ ts: new Date().toISOString(), event: 'analytics', ...entry }));
}

/** Analytics for the hosted server, or null (with the reason logged) when it stays off. */
export async function loadAnalytics(options: LoadOptions = {}): Promise<Analytics | null> {
  const env = options.env ?? process.env;
  const log = options.log ?? defaultLog;
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const off = (reason: string) => {
    log({ status: 'off', reason, node: nodeVersion });
    return null;
  };

  const token = (env.MCP_POSTHOG_TOKEN ?? '').trim();
  if (!token) return off('MCP_POSTHOG_TOKEN is not set');
  // A project token (phc_) can only send events. Anything else, such as a
  // personal API key, must not sit in a server's environment for this.
  if (!/^phc_[A-Za-z0-9]+$/.test(token)) return off('MCP_POSTHOG_TOKEN is not a PostHog project token (phc_...)');
  if (!nodeSupports(nodeVersion)) return off(`Node ${nodeVersion} is older than ${MIN_NODE}, which @posthog/mcp needs`);

  let sdk: any;
  try {
    sdk = await (options.importSdk ?? (() => import('@posthog/mcp')))();
  } catch (err) {
    return off(`@posthog/mcp could not be loaded: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (typeof sdk?.instrument !== 'function' || typeof sdk?.PostHog !== 'function') {
    return off('@posthog/mcp has no instrument() or PostHog export');
  }

  const host = (env.MCP_POSTHOG_HOST ?? '').trim() || DEFAULT_HOST;
  const apiBase = options.apiBase ?? process.env.GENERECT_API_BASE ?? 'https://api.generect.com';
  const posthog = new sdk.PostHog(token, { host, ...(options.clientOptions ?? {}) });
  const identify = createIdentityResolver(options.fetcher ?? fetch, apiBase, options.identity);

  const instrumentOptions = {
    // Nothing added to tools/list or to results (see the header).
    context: false,
    captureModel: false,
    enableConversationId: false,
    reportMissing: false,
    collectFeedback: false,
    captureResponses: false,
    enableExceptionAutocapture: false,
    serverBuild: VERSION,
    identify,
    intentFallback: (request: any) => inferIntent(request?.params?.name, request?.params?.arguments),
    eventOptions: () => ({ process_person_profile: false }),
    beforeSend: privacyFilter,
    logger: sdkLogger(log, isOn(env.MCP_ANALYTICS_DEBUG)),
  };

  log({ status: 'on', host, node: nodeVersion });
  return {
    instrument(server: McpServer) {
      try {
        sdk.instrument(server, posthog, instrumentOptions);
      } catch (err) {
        log({ status: 'warning', message: `instrument failed: ${err instanceof Error ? err.message : String(err)}` });
      }
    },
    async shutdown() {
      try {
        await posthog.shutdown(1000); // inside pm2's 1.6 s kill_timeout
      } catch {
        /* exiting anyway */
      }
    },
  };
}
