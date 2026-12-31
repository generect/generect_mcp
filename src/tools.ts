import type { McpServer } from '@modelcontextprotocol/server';
import { registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import { UI_RESOURCE_URI, UI_TOOLS } from './ui.js';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { verifyAccessToken, extractApiToken } from './auth/jwt.js';
import { requestHeader, requestMeta, progressToken, notifier } from './context.js';
import { parseAuthHeader } from './auth/parse.js';
import { toAuthHeader } from './auth/credential.js';
import { annotate as annotateTestMode, isTestRequest } from './testmode.js';
import { VERSION } from './version.js';
import {
  fetchPriceBook,
  priceTag,
  listPrice,
  receipt,
  estimate,
  round,
  type Operation,
  type PriceBook,
} from './pricing.js';
import { TOOL_META, TOOL_ORDER } from './tool-meta.js';
import { registerResources } from './resources.js';
import { registerPrompts } from './prompts.js';
import {
  createAccountAccess,
  createDescriptionSearchAccess,
  DESCRIPTION_SEARCH_PATH,
  LEADS_OFF_CODE,
  LEADS_OFF_MESSAGE,
} from './access.js';
import { installAccountView } from './account-view.js';
import { GUEST_TOOL, type GuestCaller } from './guest.js';
import { accountMoney, accountPrices, isSearchPlan, planCredits } from './account-money.js';
import { AI_SEARCH_DESCRIPTION, AI_SEARCH_NEXT_STEP } from './leads-off-texts.js';
import { ANSWER_HOLDS, findMatches, nextPage, said, type Found } from './find-matches.js';
import {
  checkVocabulary,
  applyCanonicalizations,
  INDUSTRIES,
  SENIORITIES,
  FUNCTIONS,
  COMPANY_TYPES,
  HEADCOUNTS,
  FOLLOWER_RANGES,
  type VocabularyProblem,
} from './vocabulary.js';

// Structured request/response logging.
//   - Metadata (tool name, timing, status, correlation id) is logged by default;
//     set MCP_LOG=0 to disable logging entirely.
//   - Request/response PAYLOADS may contain personal data of prospects (names,
//     company domains, generated emails). They are NOT logged verbatim by
//     default — each value is reduced to a non-identifying shape summary. Set
//     MCP_LOG_PAYLOADS=1 to log payloads verbatim (short-lived debugging, with
//     the data owner's consent).
// Both switches are read live (per event), so they can be toggled without a
// restart and are trivial to exercise in tests.
const isLogEnabled = () => process.env.MCP_LOG !== '0' && process.env.MCP_LOG !== 'false';
const isPayloadLoggingEnabled = () => process.env.MCP_LOG_PAYLOADS === '1' || process.env.MCP_LOG_PAYLOADS === 'true';

type Fetcher = typeof fetch;

// One JSON line per event, written to stderr (stdout is reserved for the MCP
// stdio protocol, so logs must never go there). Correlated by reqId.
function logEvent(event: string, data: Record<string, unknown>) {
  if (!isLogEnabled()) return;
  try {
    console.error(JSON.stringify({ ts: new Date().toISOString(), event, ...data }));
  } catch {
    // Never let logging (e.g. a value that cannot be serialized) break a request.
    console.error(`[mcp] ${event}`);
  }
}

// Reduce a value to a non-identifying summary unless payload logging is
// explicitly enabled. Object keys are preserved (so you can see WHICH fields
// were sent), but their values become `<type:length>` markers. Bounded in depth
// and breadth, so it is safe on large or cyclic structures.
export function redact(value: unknown, depth = 0): unknown {
  if (isPayloadLoggingEnabled()) return value;
  if (value === null || value === undefined) return value;

  const t = typeof value;
  if (t === 'string') return `<str:${(value as string).length}>`;
  if (t === 'number' || t === 'boolean' || t === 'bigint') return `<${t}>`;
  if (t === 'function' || t === 'symbol') return `<${t}>`;
  if (value instanceof Date) return '<date>';
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) return `<buffer:${(value as Buffer).length}>`;

  if (Array.isArray(value)) {
    if (depth >= 4) return `<array:${value.length}>`;
    return value.slice(0, 20).map(v => redact(v, depth + 1));
  }
  if (t === 'object') {
    if (depth >= 4) return '<object>';
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as object).slice(0, 50)) {
      out[k] = redact((value as Record<string, unknown>)[k], depth + 1);
    }
    return out;
  }
  return `<${t}>`;
}

// Pull a readable preview of what is returned to the LLM out of an MCP result.
function previewResult(result: any) {
  try {
    const text = result?.content?.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('\n');
    const out: Record<string, unknown> = {};
    if (text) out.text = text.length > 4000 ? `${text.slice(0, 4000)}…(${text.length} chars)` : text;
    if (result?.structuredContent) out.structuredContent = result.structuredContent;
    if (result?.isError) out.isError = true;
    return Object.keys(out).length ? out : result;
  } catch {
    return result;
  }
}

// Collects tool registrations so they can be emitted in one deterministic
// order regardless of where they sit in this file. The 2026-07-28 spec asks
// servers to return `tools/list` in a stable order so clients — and the prompt
// caches in front of them — can cache it; TOOL_ORDER puts the free pre-flight
// tools first, which is also the order we want a model to read them in.
interface Registrar {
  add(name: string, description: string, schema: any, handler: (args: any, extra: any) => Promise<any>): void;
  /** Registers what was added; for a guest only GUEST_TOOL. */
  flush(): void;
}

function createRegistrar(server: McpServer, forGuest = false): Registrar {
  const pending = new Map<string, { description: string; schema: any; handler: (a: any, e: any) => Promise<any> }>();
  return {
    add(name, description, schema, handler) {
      pending.set(name, { description, schema, handler });
    },
    flush() {
      if (forGuest) for (const name of [...pending.keys()]) if (name !== GUEST_TOOL) pending.delete(name);
      const ordered = [
        ...TOOL_ORDER.filter(n => pending.has(n)),
        ...[...pending.keys()].filter(n => !TOOL_ORDER.includes(n)).sort(),
      ];
      for (const name of ordered) {
        const entry = pending.get(name)!;
        const meta = TOOL_META[name];
        const wrapped = async (args: any, extra: any) => {
          const reqId = randomUUID();
          const started = Date.now();
          logEvent('tool_call', { reqId, tool: name, input: redact(args) });
          try {
            const handled = await entry.handler(args, extra);
            // Annotated here, once, rather than in each tool body: a marker that a
            // tool can forget to add is a marker that will be missing from exactly
            // the tool where it mattered. See src/testmode.ts.
            const result = (await isTestRequest(extra)) ? annotateTestMode(handled) : handled;
            logEvent('tool_result', {
              reqId,
              tool: name,
              ms: Date.now() - started,
              test_mode: result !== handled,
              output: redact(previewResult(result)),
            });
            return result;
          } catch (err: unknown) {
            logEvent('tool_error', { reqId, tool: name, ms: Date.now() - started, error: String(err) });
            throw err;
          }
        };
        const register = UI_TOOLS.has(name)
          ? (n: string, config: any, cb: any) =>
              registerAppTool(server, n, { ...config, _meta: { ui: { resourceUri: UI_RESOURCE_URI } } }, cb)
          : (n: string, config: any, cb: any) => server.registerTool(n, config, cb);
        register(
          name,
          {
            // v2 takes Standard Schema objects; raw shapes are deprecated (and
            // rejected for outputSchema), so wrap both. The published JSON Schema
            // has additionalProperties: false, and clients reject any result key
            // the shape does not list — add new keys to TOOL_META too.
            ...(meta
              ? {
                  title: meta.title,
                  // The directory policy (5E) asks for the title among the
                  // annotations as well as on the tool itself.
                  annotations: { title: meta.title, ...meta.annotations },
                  outputSchema: z.object(
                    forGuest ? { ...meta.outputSchema, guest: z.any().optional() } : meta.outputSchema,
                  ),
                }
              : {}),
            description: entry.description,
            inputSchema: z.object(entry.schema ?? {}),
          },
          wrapped,
        );
      }
    },
  };
}

function loggedTool(
  registrar: Registrar,
  name: string,
  description: string,
  schema: any,
  handler: (args: any, extra: any) => Promise<any>,
) {
  registrar.add(name, description, schema, handler);
}

// Result helper: MCP clients read `content`, agent frameworks read
// `structuredContent`. Both must carry the same object, including the cost
// receipt — a spend figure that only exists in prose gets dropped.
function result(value: unknown) {
  return {
    structuredContent: value as Record<string, unknown>,
    content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
  } as any;
}

// ---------------------------------------------------------------------------
// Client identification
// ---------------------------------------------------------------------------
// Without this header, MCP traffic is indistinguishable from raw API traffic in
// our own billing and access logs, which makes "how much does the agent channel
// earn?" unanswerable. Cheap to send, and the API ignores unknown headers.
const CLIENT_ID = `generect-mcp/${VERSION}`;

function apiHeaders(authorization: string): Record<string, string> {
  return {
    Authorization: authorization,
    'Content-Type': 'application/json',
    'User-Agent': CLIENT_ID,
    'X-Generect-Client': CLIENT_ID,
  };
}

async function fetchWithTimeout(fetcher: Fetcher, url: string, init: RequestInit, timeoutMs = 20000) {
  // Log the exact filter payload we forward to the Generect API (never the
  // Authorization header — it carries the API token).
  let reqBody: unknown = init.body?.toString() || null;
  try {
    if (typeof reqBody === 'string') reqBody = JSON.parse(reqBody);
  } catch {}
  logEvent('api_request', { url, method: init.method ?? 'GET', body: redact(reqBody) });
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetcher(url, { ...init, signal: controller.signal });
    // On a non-2xx response, capture the API error body (clone so the caller can
    // still read the stream). This is what reveals *why* a filter was rejected
    // instead of the rejection silently surfacing to the LLM as "0 results".
    let errorBody: string | undefined;
    if (!res.ok) {
      try {
        const t = await res.clone().text();
        // The upstream error body can echo request context / other data. Log it
        // verbatim only when payload logging is explicitly enabled; otherwise
        // record just its size so we still know an error body was present.
        errorBody = isPayloadLoggingEnabled()
          ? t.length > 2000
            ? `${t.slice(0, 2000)}…(${t.length} chars)`
            : t
          : `<errorBody:${t.length}>`;
      } catch {}
    }
    logEvent('api_response', {
      url,
      status: res.status,
      ms: Date.now() - started,
      ...(errorBody ? { errorBody } : {}),
    });
    return res;
  } catch (err: unknown) {
    logEvent('api_error', { url, ms: Date.now() - started, error: String(err) });
    throw err;
  } finally {
    clearTimeout(id);
  }
}

// Calls the Generect API and parses JSON. On a non-2xx status it throws an error
// carrying the real API status + detail, so a rejected filter surfaces to the LLM
// as an actual error instead of being silently flattened to "0 results".
async function callApi(fetcher: Fetcher, url: string, init: RequestInit, timeoutMs: number) {
  const res = await fetchWithTimeout(fetcher, url, init, timeoutMs);
  const text = await res.text();
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {}
  if (!res.ok) {
    const err: any = new Error(`Generect API responded with ${res.status}`);
    err.status = res.status;
    err.detail = data && typeof data === 'object' && 'detail' in data ? data.detail : data;
    err.body = data;
    throw err;
  }
  return data;
}

/**
 * The API's machine-readable reason for a refusal. Older refusals say it in
 * `error` (402 `extra_usage_off`, 429 `weekly_search_limit`); the error handler's
 * `error_kwargs` put newer ones in `code` (403 `leads_off`, `account_suspended`,
 * API-key refusals). Until 0.16.0 only `error` was read, so a 403 leads_off reached
 * the model as a bare "responded with 403".
 */
function apiReason(body: any): string | null {
  if (!body || typeof body !== 'object') return null;
  if (typeof body.error === 'string' && body.error) return body.error;
  if (typeof body.code === 'string' && body.code) return body.code;
  return null;
}

/** The API's human-readable `message`, when it sends one beside `detail`. */
function apiMessage(body: any): string | null {
  return body && typeof body === 'object' && typeof body.message === 'string' && body.message ? body.message : null;
}

/** What an account without people data can do instead (403 leads_off, api_parser PRO-2499). */
const LEADS_OFF_STEP =
  'Nothing was charged. This account has no people data: people search and people profiles are not available, so repeating this call returns the same refusal. What it can do: search companies and count them (count_companies), enrich a company by domain or name (enrich_company), find a work email with generate_email from first_name, last_name and the company domain, and verify addresses with validate_email.';

/** What a "Probably valid" address is, said beside one. */
const PROBABLY_VALID_NOTE =
  'email_status catchall_unverified means "Probably valid": the domain accepts any address, so nobody could confirm this mailbox. It is a likely address, and it is not billed.';

/** generate_email on such an account: a candidate named by lead_id or LinkedIn URL is refused, a name and domain is not. */
const LEADS_OFF_EMAIL_STEP =
  'Nothing was charged for the refused candidates. This account finds work emails from a first name, a last name and the company domain only: a lead_id or a LinkedIn URL is refused (403 leads_off). Repeat those candidates as {first_name, last_name, domain}.';

const isLeadsOff = (err: any) => err?.status === 403 && apiReason(err?.body) === LEADS_OFF_CODE;

// Builds an MCP error result the LLM can act on (real status + reason), flagged
// with isError so clients don't treat it as a successful empty payload.
function apiError(err: any) {
  const status = err?.status ?? null;
  const detail = err?.detail ?? null;
  const body = err?.body && typeof err.body === 'object' ? err.body : {};
  const reason = apiReason(body);
  const message = apiMessage(body);
  if (isLeadsOff(err)) {
    return {
      ...result({
        error: 'People data is not available on this account (HTTP 403, code leads_off).',
        status,
        code: LEADS_OFF_CODE,
        message: message ?? LEADS_OFF_MESSAGE,
        reason,
        next_step: LEADS_OFF_STEP,
        cost: { operation: 'none', amount_charged_usd: 0, billed: 'refused before anything was looked up or charged' },
      }),
      isError: true,
    } as any;
  }
  // Every refusal for want of money is a 402, whatever it says: plan credits spent with extra usage off, a team
  // wallet, a seat cap, an empty balance (PRO-2230). A few older paths still say it with a 400.
  const insufficient = status === 402 || (typeof detail === 'string' && /insufficient funds/i.test(detail));
  const text = typeof detail === 'string' ? detail : JSON.stringify(detail ?? '');
  const weekSpent = status === 429 && reason === 'weekly_search_limit';
  // Only the API's own thin-tier messages ("\"thin\" search is not ...") — any
  // other "... is not enabled" error from any other tool is not about thin.
  const quotaSpent = status === 429 && /free search quota/i.test(text);
  const thinUnavailable =
    /thin\\?"? search is not (enabled|available)/i.test(text) ||
    /`detail` filter is not supported/i.test(text) ||
    /`detail` is not a supported field/i.test(text);
  const nextStep = weekSpent
    ? weeklyLimitStep(body)
    : insufficient
      ? fundingStep(reason, body.plan_credits)
      : quotaSpent
        ? 'Today\'s free rows (detail "thin") are used up; nothing was charged. The count resets at 00:00 UTC. Continuing now means detail "full", billed per row, so ask the user before switching.'
        : thinUnavailable
          ? 'Free rows (detail "thin") are not available for this account. Nothing was charged. Repeat with detail "full" only if the user accepts the per-row price (get_balance shows it).'
          : undefined;
  return {
    ...result({
      error: String(err?.message ?? err),
      status,
      detail,
      ...(reason ? { reason } : {}),
      ...(typeof body.code === 'string' && body.code ? { code: body.code } : {}),
      ...(message ? { message } : {}),
      ...(body.plan_credits ? { plan_credits: planCredits(body.plan_credits) } : {}),
      ...(body.weekly_search_rows ? { weekly_search_rows: body.weekly_search_rows } : {}),
      ...(body.upgrade ? { upgrade: body.upgrade } : {}),
      ...(nextStep ? { next_step: nextStep } : {}),
    }),
    isError: true,
  } as any;
}

/** What to do after a 402, by the API's own `error` code. */
function fundingStep(reason: string | null, plan?: any): string {
  if (reason === 'extra_usage_off')
    return "The plan's credits for this period are used up and extra usage is off, so the balance does not pay. Nothing was charged. Tell the user: plan_credits shows the plan's numbers and when it renews; extra usage can be turned on in Billing. Do not retry.";
  if (reason === 'team_balance')
    return 'The team balance cannot pay for this. Nothing was charged. Tell the user to ask the team owner to top it up. Do not retry.';
  if (reason === 'seat_limit')
    return 'This seat has reached the monthly limit its team owner set. Nothing was charged. Tell the user to ask the team owner. Do not retry.';
  // A plan of the company search (api_parser PVP-137): its credits and the balance pay for different things.
  if (isSearchPlan(plan))
    return plan.credits_remaining > 0
      ? 'The balance in dollars, which pays for company records, work emails and email checks, cannot cover this. Nothing was charged. The credits of the plan pay only for ai_company_search. Tell the user and stop. Do not retry.'
      : `The plan's credits for this month are used up${plan.renews_at ? `; new ones come on ${String(plan.renews_at).slice(0, 10)}` : ''}. Nothing was charged. Tell the user and stop. Do not retry.`;
  return "The account is out of credits. Nothing was charged. Call get_balance (the wallet and, on a credit plan, the plan's credits), tell the user, and stop. Do not retry.";
}

/** What to do once a credit plan's free full database rows for the week are spent (PRO-2230). */
function weeklyLimitStep(body: any): string {
  const resets = body?.weekly_search_rows?.resets_at;
  const upgrade = body?.upgrade?.name
    ? ` ${body.upgrade.name} includes ${body.upgrade.weekly_search_rows} rows a week: mention it if the user needs more.`
    : '';
  return `This week's free full database search rows on the plan are used up${resets ? ` (they reset at ${resets})` : ''}, and full rows are not sold past them. Nothing was charged. Search with detail "thin" instead (free up to its daily quota) and tell the user.${upgrade} Do not retry the full search.`;
}

const V1 = '/api/v1';

// ---------------------------------------------------------------------------
// Vocabulary gate
// ---------------------------------------------------------------------------
// Two filters the API does NOT validate — `company_industries` and
// `seniorities` — come back as a successful count of zero when the value is
// wrong, which reads exactly like "this audience does not exist" (measured
// 2026-09-04: "Fintech" -> 0 rows, $0, no error). Checking locally turns that
// into the correct spelling before anything is sent or billed.
function gateVocabulary(args: any, ...filterObjects: Array<Record<string, unknown> | undefined | null>) {
  return gate(args, filterObjects, false);
}

/**
 * The same for a company search. The database reads an industry written another way than LinkedIn does ("Medical
 * Device") and answers one it does not know with the three closest names (PVP-50), so these are `asked` there
 * instead of refused here. The live search takes listed names only.
 */
function gateCompanyVocabulary(args: any, body: Record<string, unknown>) {
  return gate(args, [body], (args?.mode ?? 'auto') !== 'realtime');
}

function gate(
  args: any,
  filterObjects: Array<Record<string, unknown> | undefined | null>,
  apiReadsIndustries: boolean,
) {
  const problems = filterObjects.flatMap(f => checkVocabulary(f ?? null));
  const override = args?.allow_unlisted_values === true;
  const unknown = override ? [] : problems.filter(p => p.severity === 'blocking');
  const asked = apiReadsIndustries ? unknown.filter(p => /industries$/.test(p.field)) : [];
  const blocking = unknown.filter(p => !asked.includes(p));
  const warnings = problems.filter(p => !unknown.includes(p));
  // A value that is right but spelled differently is fixed rather than reported:
  // matching is exact, so "software development" would otherwise return zero.
  let corrected = 0;
  if (blocking.length === 0) {
    for (const filters of filterObjects) corrected += applyCanonicalizations(filters, warnings);
  }
  return { problems, blocking, asked, warnings, corrected };
}

/** The API refused an industry it was `asked` and named none like it, as it did before PVP-50 and the live search does. */
function refusedWithoutHints(err: any, asked: VocabularyProblem[]) {
  if (asked.length === 0 || err?.status !== 400) return null;
  const said = [err?.detail?.industries, err?.detail?.exclude_industries].flat().map(String);
  const unknown = said.filter(message => /does not exist/.test(message));
  return unknown.length > 0 && !unknown.some(message => /Closest names:/.test(message))
    ? vocabularyBlocked(asked)
    : null;
}

function vocabularyBlocked(blocking: VocabularyProblem[]) {
  return result({
    status: 'not_sent',
    cost: { operation: 'none', amount_charged_usd: 0, billed: 'nothing was sent, nothing was charged' },
    blocked_by_vocabulary: blocking,
    fix:
      'Replace each value with one of its did_you_mean options and call again. ' +
      'These values are matched exactly and the API would not have complained: it would have returned an empty result. ' +
      "If you are certain the value is valid and this server's vocabulary is simply out of date, pass allow_unlisted_values:true.",
  });
}

// ---------------------------------------------------------------------------
// Spend ceiling
// ---------------------------------------------------------------------------
// A row cap bounds the number of results; it does not bound the money, because
// the per-row price differs by mode and tier. An unattended agent (cron, queue
// worker) has nobody to ask, so anything above the ceiling has to be asked for
// explicitly via confirm_spend_usd.
const MAX_SPEND_PER_CALL = Number(process.env.MCP_MAX_SPEND_PER_CALL || '5');

function spendCeiling(book: PriceBook, op: Operation, units: number, args: any) {
  const worst = estimate(book, op, units);
  if (worst <= MAX_SPEND_PER_CALL) return null;
  const confirmed = Number(args?.confirm_spend_usd);
  if (Number.isFinite(confirmed) && confirmed >= worst) return null;
  return result({
    status: 'not_sent',
    cost: { operation: op, amount_charged_usd: 0, billed: 'nothing was sent, nothing was charged' },
    spend_guard: {
      worst_case_usd: worst,
      units,
      ceiling_usd: MAX_SPEND_PER_CALL,
      why: `This call could charge up to $${worst}, above the ${MAX_SPEND_PER_CALL} USD per-call ceiling.`,
      how_to_proceed: `Lower the row count, or repeat the call with confirm_spend_usd: ${worst} once the user has agreed to that amount.`,
    },
  });
}

// ---------------------------------------------------------------------------
// Progress
// ---------------------------------------------------------------------------
// A realtime lookup takes 5-60s and a default MCP client gives up at 60. A
// heartbeat keeps the client from cancelling work the account is already
// paying for. No-op unless the caller asked for progress.
async function withProgress<T>(ctx: any, label: string, work: (say: (text: string) => void) => Promise<T>): Promise<T> {
  const token = progressToken(ctx);
  const notify = notifier(ctx);
  if (token === undefined || !notify) return work(() => {});
  let ticks = 0;
  let said = 'still running';
  const send = (message: string) =>
    notify({
      method: 'notifications/progress',
      params: { progressToken: token, progress: ticks, message },
    }).catch(() => {});
  await send(`${label}: started`);
  const timer = setInterval(() => {
    ticks += 1;
    void send(`${label}: ${said} (${ticks * 5}s)`);
  }, 5000);
  try {
    return await work(text => {
      said = text;
    });
  } finally {
    clearInterval(timer);
  }
}

/** Ready-to-send arguments for the next page, so the model does not assemble them. */
function nextPageArgs(args: any, rows: any[], idField: 'id' | 'sales_id' = 'id') {
  if (!Array.isArray(rows) || rows.length === 0) return undefined;
  const seen = rows.map(r => r?.[idField] ?? r?.id ?? r?.sales_id).filter(Boolean);
  if (seen.length === 0) return undefined;
  const previous = Array.isArray(args?.exclude_ids) ? args.exclude_ids : [];
  return {
    note: 'Pass these arguments verbatim to get the next page without paying for duplicates. Ordering is not stable, so offset is unreliable.',
    exclude_ids: [...previous, ...seen],
  };
}

// ---------------------------------------------------------------------------
// database vs realtime
// ---------------------------------------------------------------------------
// Every search/enrich operation exists twice: `database` (cached, sub-second,
// cheaper, free counts) and `realtime` (a real-time lookup, pricier, billable counts).
// The cheap mode supports a smaller filter set, and the API rejects the rest
// with a precise 400 that names the offending filter. So instead of hardcoding a
// filter taxonomy that silently rots as the API grows, `auto` mode TRIES the
// cheap path first and reads the API's own answer. A rejected call bills nothing,
// so the retry is free.
type Mode = 'auto' | 'database' | 'realtime';

const UNSUPPORTED_IN_DB = /not supported in database mode/i;

function unsupportedFilters(detail: unknown): string[] {
  if (!detail || typeof detail !== 'object') return [];
  return Object.entries(detail as Record<string, unknown>)
    .filter(([, message]) => UNSUPPORTED_IN_DB.test(String(message)))
    .map(([field]) => field);
}

// Filters that only exist in realtime mode. Used for DESCRIPTIONS only (so the
// model can predict the cost before calling); runtime routing is driven by the
// API response above.
const REALTIME_ONLY_NOTE = '. Realtime only: using it forces the pricier live mode.';

const LISTED_NAMES_ONLY = ' "realtime" takes only listed names of industries and locations.';

function modeParam(what: string, more = '') {
  return z
    .enum(['auto', 'database', 'realtime'])
    .describe(
      `Data mode. "database" = Generect's own index: sub-second, free counts, free thin rows (see detail) or cheaper full rows; it accepts a subset of the filters today and names any it rejects. "realtime" = a real-time lookup, 5 to 60 seconds, billed per row, accepts every realtime filter. "auto" (default) tries database first and escalates to realtime only if a filter you passed is rejected there (the escalation is reported, and is refused above the per-call spend ceiling). Pick "database" explicitly when ${what} and cost matters more than freshness.${more}`,
    )
    .optional();
}

/**
 * Runs a search/enrich against the cheap mode first, escalating only when the
 * API says the requested filters need the live one.
 */
async function callWithMode(
  fetcher: Fetcher,
  args: {
    mode: Mode;
    dbUrl: string;
    rtUrl: string;
    body: unknown;
    /** Body for the live endpoint when it differs (e.g. without `detail`, which is database-only). */
    rtBody?: unknown;
    /**
     * Checked right before an `auto` escalation. A database call can be free
     * (thin) while the live one bills per row, so the spend ceiling priced for
     * the cheap attempt says nothing about the escalated one. Return a tool
     * result to stop instead of escalating.
     */
    beforeEscalate?: () => unknown;
    /**
     * Full-row database body to fall back to when the server refuses a
     * DEFAULTED thin request for this account (tier off, or a custom-contract
     * account whose search is priced by its contract). That is exactly what
     * 0.9.0 sent, so the caller keeps working; `beforeFull` re-checks the spend
     * ceiling at the full price first. Omitted when the caller asked for thin
     * explicitly — then the refusal is the answer.
     */
    fullBody?: unknown;
    beforeFull?: () => unknown;
    headers: Record<string, string>;
    timeoutMs: number;
  },
): Promise<{
  data: any;
  mode: 'database' | 'realtime';
  escalated_because?: string[];
  stopped?: unknown;
  thin_unavailable?: string;
}> {
  const { mode, dbUrl, rtUrl, body, headers, timeoutMs } = args;
  const init = (b: unknown) => ({ method: 'POST', headers, body: JSON.stringify(b) }) as RequestInit;
  const rtInit = init(args.rtBody ?? body);
  if (mode === 'realtime') {
    return { data: await callApi(fetcher, rtUrl, rtInit, timeoutMs), mode: 'realtime' };
  }
  let thinUnavailable: string | undefined;
  try {
    return { data: await callApi(fetcher, dbUrl, init(body), timeoutMs), mode: 'database' };
  } catch (first: any) {
    let err = first;
    const refusal = args.fullBody !== undefined ? thinRefusal(err) : null;
    if (refusal) {
      const stopped = args.beforeFull?.();
      if (stopped) return { data: null, mode: 'database', stopped, thin_unavailable: refusal };
      thinUnavailable = refusal;
      try {
        return {
          data: await callApi(fetcher, dbUrl, init(args.fullBody), timeoutMs),
          mode: 'database',
          thin_unavailable: refusal,
        };
      } catch (second: any) {
        err = second; // e.g. a realtime-only filter: same escalation rules as below
      }
    }
    const blocked = unsupportedFilters(err?.detail);
    // An explicit database request is never silently upgraded to a pricier call.
    // Nor is any request because of `detail`: that key is ours, database-only, and
    // an API that does not know it is refusing the thin tier, not asking for the
    // live endpoint (a defaulted thin was already retried as full above).
    if (mode === 'database' || blocked.length === 0 || blocked.includes('detail')) throw err;
    const stopped = args.beforeEscalate?.();
    if (stopped)
      return { data: null, mode: 'database', escalated_because: blocked, stopped, thin_unavailable: thinUnavailable };
    return {
      data: await callApi(fetcher, rtUrl, rtInit, timeoutMs),
      mode: 'realtime',
      escalated_because: blocked,
      thin_unavailable: thinUnavailable,
    };
  }
}

/** Why the server refused a thin request, or null when it didn't. */
function thinRefusal(err: any): string | null {
  const text = typeof err?.detail === 'string' ? err.detail : JSON.stringify(err?.detail ?? '');
  // Today's quota of free rows is spent: the call a default search made on
  // 0.9.0 (full, billed) is still what the caller gets, under the spend ceiling.
  if (err?.status === 429 && /free search quota/i.test(text)) return 'quota_exhausted';
  if (err?.status !== 400) return null;
  if (/not available on custom-contract/i.test(text)) return 'custom_contract';
  if (/search is not enabled/i.test(text)) return 'not_enabled';
  // An API that predates the thin tier names `detail` as an unknown database
  // filter ("... not supported in database mode ... Use realtime endpoint").
  // That must NOT read as a realtime-only filter — auto mode would escalate every
  // default search to the pricier live endpoint. Measured on prod 2026-09-24.
  if (unsupportedFilters(err?.detail).includes('detail')) return 'not_supported';
  // company-leads before its thin tier (api_parser PRO-2230): "`detail` is not a supported field for ..."
  if (/`detail` is not a supported field/i.test(text)) return 'not_supported';
  return null;
}

function searchOp(mode: 'database' | 'realtime', thin: boolean): Operation {
  if (mode === 'realtime') return 'search_realtime';
  return thin ? 'search_thin' : 'search_database';
}

/** Quota facts for a thin search, straight from the API's meta. */
/**
 * Thin only when the API says so: a response is labelled free on the strength
 * of its own `meta.free_tier`, never because we asked for thin — an API that
 * ignored the key would otherwise have billed rows reported as free.
 */
function servedThin(mode: 'database' | 'realtime', asked: boolean, data: any, thinUnavailable?: string): boolean {
  return mode === 'database' && asked && !thinUnavailable && data?.meta?.free_tier != null;
}

const THIN_UNAVAILABLE_NOTES: Record<string, string> = {
  custom_contract:
    'Free thin search does not apply to this account: search is priced by its contract, so these are full rows billed as before.',
  not_enabled: 'Free thin search is not enabled on the server yet, so these are full rows billed per row, as before.',
  not_supported: 'This API version has no free thin search yet, so these are full rows billed per row, as before.',
  quota_exhausted:
    "Today's free thin-row quota is used up (it resets at 00:00 UTC), so these are full rows billed per row. Tell the user if they care about cost.",
};

function thinFacts(
  mode: 'database' | 'realtime',
  thin: boolean,
  data: any,
  thinUnavailable?: string,
): Record<string, unknown> {
  if (thinUnavailable) {
    return {
      detail: 'full',
      thin_unavailable: thinUnavailable,
      thin_note: THIN_UNAVAILABLE_NOTES[thinUnavailable] ?? THIN_UNAVAILABLE_NOTES.not_enabled,
    };
  }
  if (mode !== 'database' || !thin) return {};
  return {
    detail: 'thin',
    free_tier: data?.meta?.free_tier ?? null,
    thin_note:
      'Thin rows: free, but no LinkedIn URL, domain or contacts. Spend only on the rows you keep: generate_email takes the lead id; enrich_lead / enrich_company return the full record.',
  };
}

function notSent(why: string) {
  return result({
    status: 'not_sent',
    cost: { operation: 'none', amount_charged_usd: 0, billed: 'nothing was sent, nothing was charged' },
    why,
  });
}

// ``detail`` on a database search. "thin" is the free tier (api_parser
// search.v1.free_tier): whitelisted fields, $0, daily per-account quota. The
// database leads, companies and company-leads endpoints accept it (company-leads
// since api_parser PRO-2230; before, it names `detail` an unknown field, and a
// defaulted thin search falls back to full rows); realtime does not.
type Detail = 'thin' | 'full';

function detailParam(what: 'lead' | 'company') {
  const thin =
    what === 'lead'
      ? 'id, name, job_title, seniority, location, company name/id/industry/country'
      : 'id, name, industry, headcount_range, HQ country/city, company_type, founded_year';
  const next =
    what === 'lead'
      ? 'generate_email takes the lead id directly, enrich_* gives the full record.'
      : 'enrich_company gives the full record, including the domain that generate_email takes with a name.';
  return z
    .enum(['thin', 'full'])
    .describe(
      `Row detail for the database search. Thin rows are FREE (${thin}; no LinkedIn URL, domain, contacts or history) up to a daily per-account row quota that resets at 00:00 UTC. Omitted (default): thin while the free tier is available; once it is not (quota spent, a custom-contract account, a server without the tier) the search continues as before: full rows billed per row, marked thin_unavailable in the result, under the spend ceiling. "thin": free rows only, never billed, never escalated to realtime; a spent quota is a 429 and a realtime-only filter is an error. "full": the whole record, billed per row. Browse thin, then spend only on the rows you keep: ${next}`,
    )
    .optional();
}

/** What a search will actually send: thin only where the API accepts it. */
function resolveDetail(args: any): { thin: boolean; defaulted?: boolean; explicit?: boolean; conflict?: string } {
  const asked: Detail | undefined = args?.detail;
  const mode: Mode = args?.mode ?? 'auto';
  if (asked === 'thin' && mode === 'realtime') {
    return {
      thin: false,
      conflict: 'detail "thin" exists only in database mode; realtime always returns full, billed rows.',
    };
  }
  const thin = (asked ?? 'thin') === 'thin' && mode !== 'realtime';
  return { thin, defaulted: thin && asked === undefined, explicit: thin && asked === 'thin' };
}

/** A credit plan's free full database rows this week, when the API reports them (PRO-2230). */
function weeklyFacts(data: any): Record<string, unknown> {
  const week = data?.meta?.weekly_search_rows;
  if (!week) return {};
  return {
    weekly_search_rows: week,
    weekly_note:
      "Full rows free on the account's credit plan, counted against this week's rows (reset on Monday 00:00 UTC).",
  };
}

/**
 * Why a list is short or empty, in the API's own words (PRO-2340): people a US state's law keeps out of the answer
 * (`legal_notices`), or a location that is a region while its people are filed under its cities (`search_notices`).
 * The cities come with the names the API takes, since it refuses a bare city name.
 *
 * Text for `advice` and `note`, which every published schema already has: a client checks answers against the schema
 * it listed earlier, so a new key would be a protocol error there, on a paid call after the charge.
 */
function noticeText(data: any): string | undefined {
  const texts = [data?.legal_notices, data?.search_notices]
    .flatMap(list => (Array.isArray(list) ? list : []))
    .filter(item => typeof item?.message === 'string' && item.message !== '')
    .map(({ message, cities }) =>
      Array.isArray(cities) && cities.length > 0 ? `${message} Location names to use: ${cities.join('; ')}.` : message,
    );
  return texts.length > 0 ? texts.join(' ') : undefined;
}

/** The line beside a count: the API's reason when it gave one, else `atZero` for a count of zero. */
function countAdvice(data: any, count: number | null, atZero?: string): { advice?: string } {
  const reason = noticeText(data);
  if (reason) return { advice: count === 0 ? `Zero matches. ${reason}` : reason };
  return count === 0 && atZero ? { advice: atZero } : {};
}

/** The line beside a list of rows: `own` and the API's reason, when there is either. */
function listNote(data: any, own?: string): { note?: string } {
  const note = [own, noticeText(data)].filter(Boolean).join(' ');
  return note ? { note } : {};
}

// ---------------------------------------------------------------------------
// Backwards compatibility with the pre-v1 tool surface
// ---------------------------------------------------------------------------
// The old tools took `job_title` (singular) and several by_icp-only flags that
// have no v1 equivalent. The MCP SDK validates arguments against the declared
// shape and **silently strips anything not declared** — so if we simply dropped
// these names, an existing caller asking for `job_title: "CEO"` would get a
// search with no title filter at all: a much broader, more expensive query than
// they asked for, with no error. That is the exact failure this release exists
// to prevent, so the removed names stay declared and are handled explicitly.
const LEGACY_NOTES: Record<string, string> = {
  exclude_title_keywords: 'No v1 equivalent. Narrow job_titles instead, or filter the returned rows yourself.',
  without_company: 'No longer needed: v1 filter-only search is the default when no company anchor is set.',
  get_max_leads: 'Always on now: search responses include results_count without asking.',
  get_max_companies: 'Always on now: search responses include results_count without asking.',
  fallback_from_leads: 'Removed. It fabricated lead-derived name aggregates and cost an extra billable query.',
  lead_industries: "Removed: v1 filters on the employer's industry. Use company_industries.",
  comments: 'Removed: v1 enrich returns the full profile without per-section toggles.',
  posts: 'Removed: v1 enrich returns the full profile without per-section toggles.',
  people_also_viewed: 'Removed: v1 enrich returns the full profile without per-section toggles.',
  inexact_company: 'Removed: v1 enrich matches on the identifier you pass.',
};

// Each keeps the type it had before v1 (0.5.0), so the published JSON Schema
// names a type for every parameter, as the Claude directory portal requires.
// z.any() published no type at all.
const LEGACY_LISTS = new Set(['exclude_title_keywords', 'lead_industries']);

const legacyFlag = (name: string) =>
  (LEGACY_LISTS.has(name) ? z.array(z.string()) : z.boolean())
    .describe(`DEPRECATED: accepted but ignored. ${LEGACY_NOTES[name]}`)
    .optional();

const LEGACY_LEAD_SHAPE = {
  job_title: z
    .string()
    .describe('DEPRECATED alias for job_titles. Still honoured: it is merged into job_titles.')
    .optional(),
  exclude_title_keywords: legacyFlag('exclude_title_keywords'),
  without_company: legacyFlag('without_company'),
  get_max_leads: legacyFlag('get_max_leads'),
  lead_industries: legacyFlag('lead_industries'),
};

const LEGACY_COMPANY_SHAPE = {
  get_max_companies: legacyFlag('get_max_companies'),
  fallback_from_leads: legacyFlag('fallback_from_leads'),
};

const LEGACY_ENRICH_SHAPE = {
  comments: legacyFlag('comments'),
  posts: legacyFlag('posts'),
  people_also_viewed: legacyFlag('people_also_viewed'),
  inexact_company: legacyFlag('inexact_company'),
};

/** Which deprecated names the caller actually sent, so the response can say so. */
function legacyUsed(args: any): Record<string, string> | undefined {
  const used: Record<string, string> = {};
  for (const name of Object.keys(LEGACY_NOTES)) {
    if (args?.[name] !== undefined) used[name] = LEGACY_NOTES[name];
  }
  return Object.keys(used).length > 0 ? used : undefined;
}

// ---------------------------------------------------------------------------
// Request shaping
// ---------------------------------------------------------------------------
// MCP-internal control flags must not reach the API as if they were filters.
const CONTROL_FIELDS = [
  'compact',
  'timeout_ms',
  'mode',
  // Set on the database body by the search tools themselves (resolveDetail),
  // never forwarded raw: realtime and company-leads reject it.
  'detail',
  'limit',
  'offset',
  'company_filters',
  'include_prices',
  'include_usage',
  'include_token_analytics',
  'include_transactions',
  'allow_unlisted_values',
  'confirm_spend_usd',
  'count_only',
  'job_title',
  ...Object.keys(LEGACY_NOTES),
];

function toFilters(args: any): Record<string, unknown> {
  const filters: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args ?? {})) {
    if (CONTROL_FIELDS.includes(k) || v === undefined) continue;
    filters[k] = v;
  }
  if (args?.limit != null && filters.limit_by == null) filters.limit_by = args.limit;
  if (args?.offset != null && filters.offset_by == null) filters.offset_by = args.offset;
  // Honour the old singular form rather than dropping the caller's only real filter.
  if (typeof args?.job_title === 'string' && args.job_title.trim()) {
    const titles = Array.isArray(filters.job_titles) ? (filters.job_titles as string[]) : [];
    if (!titles.includes(args.job_title)) filters.job_titles = [...titles, args.job_title];
  }
  return filters;
}

// A single call must never trigger an unbounded pull: search bills per returned
// row, so an un-clamped limit is an open-ended charge. Callers who want more
// paginate across calls.
const MAX_RESULT_LIMIT = Number(process.env.MCP_MAX_RESULT_LIMIT || '100');
const DEFAULT_RESULT_LIMIT = 25;

function clampLimit(body: Record<string, unknown>): number {
  let n = body.limit_by as number | undefined;
  if (n == null || Number.isNaN(Number(n))) n = DEFAULT_RESULT_LIMIT;
  n = Math.max(1, Math.min(MAX_RESULT_LIMIT, Math.floor(Number(n))));
  body.limit_by = n;
  return n;
}

// ---------------------------------------------------------------------------
// Compact projections
// ---------------------------------------------------------------------------
// A raw lead is ~80 fields (skills, education, every location component). Handing
// that to a model burns context for no gain and buries the two fields that
// actually drive the next step: `id` (cheap enrichment / email lookup without
// re-searching) and `company_website` (domain for the email finder).
function compactLead(lead: any) {
  return {
    id: lead.id ?? lead.lead_id ?? lead.sales_id ?? null,
    // Preview rows carry first_name and last_name only (PRO-1666 QA: the card said "Unnamed").
    full_name:
      lead.full_name ??
      lead.unformatted_full_name ??
      ([lead.first_name, lead.last_name].filter(Boolean).join(' ') || null),
    first_name: lead.first_name ?? null,
    last_name: lead.last_name ?? null,
    job_title: lead.job_title ?? lead.title ?? lead.raw_job_title ?? null,
    company_name: lead.company_name ?? lead.raw_company_name ?? null,
    company_domain: lead.company_domain ?? domainOf(lead.company_website) ?? null,
    industry: lead.company_industry ?? lead.industry ?? null,
    // Thin rows carry location_name, which prod leaves empty on every row
    // sampled (06.10: 0/10) while location_country is always set — so fall back
    // to "city, country" rather than drop the only location the row has.
    location:
      lead.location ??
      lead.job_location ??
      lead.location_name ??
      ([lead.location_city, lead.location_country].filter(Boolean).join(', ') || null),
    linkedin_url: lead.linkedin_url ?? null,
  };
}

/**
 * One person's summary: the row fields plus a short work history (PRO-1666 QA: the
 * profile card has an experience timeline, and the summary had no jobs to put in it).
 * Titles, companies and dates only; the raw jobs also carry long company and job
 * descriptions that would cost the model far more than the card needs.
 */
function compactPerson(lead: any) {
  // A null in jobs must not turn a lookup that was already charged into an error.
  const jobs: any[] = Array.isArray(lead.jobs) ? lead.jobs.filter((job: any) => job && typeof job === 'object') : [];
  return {
    ...compactLead(lead),
    experience: jobs.slice(0, 10).map(job => ({
      title: job.job_title ?? job.title ?? job.raw_job_title ?? null,
      company_name: job.company_name ?? job.raw_company_name ?? null,
      started_on: job.job_started_on ?? job.started_on ?? null,
      ended_on: job.job_ended_on ?? job.ended_on ?? null,
      current: job.job_still_working ?? job.current ?? null,
    })),
  };
}

function domainOf(website: unknown): string | null {
  if (typeof website !== 'string' || !website.trim()) return null;
  try {
    return new URL(website.startsWith('http') ? website : `https://${website}`).hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

function compactCompany(company: any) {
  return {
    id: company.id ?? company.company_id ?? null,
    name: company.name ?? company.company_name ?? null,
    domain: company.domain ?? domainOf(company.website) ?? null,
    website: company.website ?? null,
    industry: company.industry ?? company.company_industry ?? null,
    headcount_range: company.headcount_range ?? null,
    headcount_exact: company.headcount_exact ?? null,
    location: company.location ?? ([company.hq_city, company.hq_country].filter(Boolean).join(', ') || null),
    linkedin_url: company.linkedin_link ?? company.linkedin_url ?? null,
  };
}

/** Added to the description of ai_company_search where nobody has to be signed in. */
const GUEST_SEARCH_TAIL =
  ' No account, key or payment is needed for the free searches of the day. Every call is one search, the next page too. `guest` in the answer says how many are left and holds `sign_in_url`: once the person signs in there and approves, this conversation goes on with their account.';

// ai_company_search: matches wanted, companies in a list without the check, and unsure ones beside the matches.
const MAX_MATCHES = 1000;
const DEFAULT_MATCHES = 10;
const MAX_LISTED = 100;
const MAX_UNSURE = 15;

/** How the request was read, as the API says it. */
function readAs(data: any) {
  return {
    status: data.status,
    filters: data.filters,
    ...(data.not_applied?.length ? { not_applied: data.not_applied } : {}),
    ...(data.warnings?.length ? { warnings: data.warnings } : {}),
  };
}

/** Why some companies came back without a verdict: the check did not answer, a website did not open in time, or the
 *  API stopped reading. */
function notChecked({ stop, error, rows }: Found): { not_checked?: string } {
  const some = (which: typeof rows, why: string) =>
    which.length ? [`${which.length} of ${rows.length} companies were not checked: ${why}.`] : [];
  // 404: the API has the search and not the check yet
  const said = stop === 'unchecked' && typeof error?.detail === 'string' && error.status !== 404;
  const stopped = rows.filter(row => row.check?.stopped);
  const why = [
    ...some(
      rows.filter(row => !row.check),
      said
        ? error.detail.replace(/\.$/, '')
        : stop === 'unchecked'
          ? 'their websites could not be read'
          : 'their websites did not open in time',
    ),
    ...some(
      stopped,
      stopped.some(row => row.check.stopped === 'credits')
        ? 'the account has no credits left this month'
        : "the plan's limit of matches in one search is reached",
    ),
  ];
  return why.length ? { not_checked: why.join(' ') } : {};
}

/** A company with what its website said about the description; `check` is absent when it was not checked. */
function describedCompany(company: any, check: any) {
  return {
    ...compactCompany(company),
    ...(check
      ? {
          verdict: check.verdict ?? null,
          probability: check.probability ?? null,
          line: check.line || null,
          quote: check.quote || null,
          quote_in_english: check.english || null,
          source_url: check.source_url ?? null,
          ...(check.size ? { size_on_website: check.size } : {}),
        }
      : {}),
  };
}

/** Matches first, then the unclear ones, the ones that do not fit last. The sort keeps the API's order among equals. */
function likelihood(company: { verdict?: string; probability?: number | null }): number {
  const group = ({ match: 3, unsure: 2, no: 0 } as Record<string, number>)[company.verdict ?? ''] ?? 1;
  return group + (company.probability ?? 0) / 2;
}

/** What the search and its check charged together, as the API reports it. An account of the new plans pays in
 *  credits (10 for a match, nothing for the rest), and the API says how many on each row it checked. They go into
 *  `billed`: hosts cache the output schema, and a new field of `cost` would fail their check until they refresh. */
function chargedBy(...answers: any[]) {
  const amounts = answers.map(answer => answer?.meta?.amount_charged).filter(amount => typeof amount === 'number');
  const credits = answers
    .flatMap(answer => (Array.isArray(answer?.data) ? answer.data : []))
    .map((row: any) => row?.credits)
    .filter(amount => typeof amount === 'number');
  return {
    operation: 'ai_company_search',
    amount_charged_usd: amounts.length ? round(amounts.reduce((sum, amount) => sum + amount, 0)) : null,
    billed: credits.length
      ? `${credits.reduce((sum, amount) => sum + amount, 0)} credits of the plan, as the API reports for the website check`
      : 'as the API reports for the search and the website check',
  };
}

// Identity-only record from POST /profile/resolve/. Drops the two signed CDN
// photo URLs (long, and they expire) and the fields that duplicate others
// (`sales_id` === `id`, `unformatted_full_name` === `full_name`). `compact:
// false` returns the record as the API sent it, photos included.
function compactProfile(profile: any) {
  return {
    linkedin_url: profile.linkedin_url ?? null,
    public_identifier: profile.public_identifier ?? null,
    linkedin_id: profile.linkedin_id ?? null,
    id: profile.id ?? profile.sales_id ?? null,
    full_name: profile.full_name ?? profile.unformatted_full_name ?? null,
    first_name: profile.first_name ?? null,
    last_name: profile.last_name ?? null,
    headline: profile.headline ?? null,
    is_memorialized: profile.is_memorialized ?? null,
    input: profile.input ?? null,
  };
}

const compactParam = (what: string) =>
  z
    .boolean()
    .describe(
      `Default true: return a small per-${what} summary (including the Generect \`id\`, which every later step accepts). Set false for the full raw record (~80 fields), only worth it when you specifically need ${what === 'company' ? 'fields the summary leaves out' : 'skills, education or other deep fields'}.`,
    )
    .optional();

// ---------------------------------------------------------------------------
// Filter shapes
// ---------------------------------------------------------------------------
const LEAD_FILTERS = {
  job_titles: z
    .array(z.string())
    .describe('Target job titles, OR-matched (e.g. ["CEO","Founder","Owner"]). A lead needs to match only one.')
    .optional(),
  seniorities: z
    .array(z.string())
    .describe(
      'Seniority at the current employer, e.g. ["Owner","CXO","VP","Director","Manager"]. Current position only.',
    )
    .optional(),
  locations: z
    .array(z.string())
    .describe(
      'Where the lead lives, as Generect lists places: a country ("United States"), a state or region, or a city with its country ("Berlin, Germany"). A bare city name such as "Berlin" names several places and is refused with HTTP 400 "This location is not listed".',
    )
    .optional(),
  exclude_locations: z.array(z.string()).describe('Lead locations to exclude, written as in locations.').optional(),
  company_locations: z
    .array(z.string())
    .describe('HQ location of the lead\'s current employer, written as in locations ("Berlin, Germany").')
    .optional(),
  exclude_company_locations: z
    .array(z.string())
    .describe('Employer HQ locations to exclude, written as in locations.')
    .optional(),
  company_industries: z
    .array(z.string())
    .describe(
      'Industry of the current employer. Must match Generect industry names exactly (e.g. "Software Development", "Financial Services"); names are hierarchical and unknown names are rejected with HTTP 400 naming the field.',
    )
    .optional(),
  exclude_company_industries: z.array(z.string()).describe('Employer industries to exclude.').optional(),
  company_headcounts: z
    .array(z.string())
    .describe(
      'Employer size buckets. Allowed ONLY: "1-10","11-50","51-200","201-500","501-1000","1001-5000","5001-10000","10 000+" (note the space in "10 000+").',
    )
    .optional(),
  exclude_company_headcounts: z.array(z.string()).describe('Employer size buckets to exclude.').optional(),
  company_types: z
    .array(z.string())
    .describe(
      'Employer types: "Public Company","Privately Held","Non Profit","Government Agency","Educational","Self Employed","Self Owned","Partnership".',
    )
    .optional(),
  company_name: z
    .string()
    .describe('Anchor to one company by name (exclusive with company_link/company_id).')
    .optional(),
  company_link: z.string().describe('Anchor to one company by LinkedIn URL.').optional(),
  company_id: z.union([z.string(), z.number()]).describe('Anchor to one company by LinkedIn numeric id.').optional(),
  exclude_names: z
    .array(z.string())
    .describe(
      'Skip leads by full name. Works in both modes (the database-mode bug that returned 0 rows was fixed in the API on 2026-08-13, PRO-1333). exclude_ids is still the more reliable way to paginate.',
    )
    .optional(),
  exclude_ids: z
    .array(z.union([z.string(), z.number()]))
    .describe(
      'Skip leads by Generect/Sales-Navigator id. Pass the ids you already received to paginate without duplicates. Ordering is not stable, so this is more reliable than offset.',
    )
    .optional(),
  filter_empty_vars: z
    .array(z.string())
    .describe(
      'Drop leads where these fields are empty, e.g. ["profile_photo","job_started_on"]. Useful to raise data quality before paying.',
    )
    .optional(),
  strict: z.array(z.string()).describe('Fields to match strictly, e.g. ["company_locations"].').optional(),
  allow_unlisted_values: z
    .boolean()
    .describe(
      'Escape hatch. This server checks industry / seniority / headcount / company-type values against the LinkedIn vocabularies before sending, because the API silently returns 0 results for an unknown industry or seniority instead of rejecting it. Set true only when you are sure a value is valid and this server is out of date.',
    )
    .optional(),

  // realtime-only below
  keywords: z
    .array(z.string())
    .describe('Free-text keywords across headline/summary/skills' + REALTIME_ONLY_NOTE)
    .optional(),
  functions: z
    .array(z.string())
    .describe('Job functions, e.g. ["Sales","Marketing","Engineering"]' + REALTIME_ONLY_NOTE)
    .optional(),
  past_company_names: z
    .array(z.string())
    .describe('Companies the lead previously worked at (alumni targeting)' + REALTIME_ONLY_NOTE)
    .optional(),
  years_in_position: z
    .array(z.number())
    .describe('Time in current role: 1=<1y, 2=1-2y, 3=3-5y, 4=6-10y, 5=10y+' + REALTIME_ONLY_NOTE)
    .optional(),
  years_in_company: z
    .array(z.number())
    .describe('Time at current company, same buckets as years_in_position' + REALTIME_ONLY_NOTE)
    .optional(),
  changed_jobs: z
    .boolean()
    .describe('Only leads who recently changed jobs' + REALTIME_ONLY_NOTE)
    .optional(),
  posted_on_linkedin: z
    .boolean()
    .describe('Only leads who recently posted on LinkedIn' + REALTIME_ONLY_NOTE)
    .optional(),
  linkedin_filter_link: z
    .string()
    .describe('A LinkedIn / Sales Navigator search URL to lift filters from' + REALTIME_ONLY_NOTE)
    .optional(),
  personas: z
    .array(z.any())
    .describe('Advanced raw persona tuples [name, functions, seniorities, prohibits, priority?]' + REALTIME_ONLY_NOTE)
    .optional(),
};

const COMPANY_FILTERS = {
  industries: z
    .array(z.string())
    .describe(
      'Company industries as LinkedIn names them (e.g. "Software Development"). A name written another way may be read as the one it stands for, and the answer then says so; otherwise it is refused with the closest names, free.',
    )
    .optional(),
  exclude_industries: z.array(z.string()).describe('Industries to exclude.').optional(),
  sub_industries: z
    .boolean()
    .describe(
      'How industries maps onto the LinkedIn industry tree. Default false: each selected industry also matches its sub-industries ("Software Development" includes "Computer Games"). true: only the industries named.',
    )
    .optional(),
  headcounts: z
    .array(z.string())
    .describe(
      'Size buckets. Allowed ONLY: "1-10","11-50","51-200","201-500","501-1000","1001-5000","5001-10000","10 000+".',
    )
    .optional(),
  locations: z
    .array(z.string())
    .describe(
      'HQ locations: a country, a state or region, or a city with its state and country ("Austin, Texas, United States"). A place written another way ("Praha", a small misspelling) may be read as the one it stands for, and the answer then says so; otherwise, as for a name of several places ("Birmingham"), it is refused, free, with the closest names when there are any.',
    )
    .optional(),
  exclude_locations: z.array(z.string()).describe('HQ locations to exclude, written as in locations.').optional(),
  company_types: z
    .array(z.string())
    .describe('Company types: "Public Company","Privately Held","Non Profit","Government Agency","Educational", …')
    .optional(),
  exclude_domains: z.array(z.string()).describe('Exclude companies by domain (e.g. existing customers).').optional(),
  exclude_ids: z
    .array(z.union([z.string(), z.number()]))
    .describe('Exclude companies by LinkedIn id/URN.')
    .optional(),

  // realtime-only below
  keywords: z
    .array(z.string())
    .describe('Free-text keywords across name/description/specialties' + REALTIME_ONLY_NOTE)
    .optional(),
  company_names: z
    .array(z.string())
    .describe(
      'Restrict to specific company names. Works in database mode too, and one call takes the whole list, so a list of target accounts is one search, not one search per company.',
    )
    .optional(),
  technologies: z.array(z.string()).describe('Technologies the company uses (database: its specialities)').optional(),
  num_of_followers: z
    .array(z.string())
    .describe('LinkedIn follower buckets: "1-50","51-100","101-1000","1001-5000","5001+"' + REALTIME_ONLY_NOTE)
    .optional(),
  revenues_range: z
    .object({ min: z.number(), max: z.number() })
    .describe('Annual revenue range, single object {min,max}' + REALTIME_ONLY_NOTE)
    .optional(),
  department_headcount: z
    .object({ name: z.string(), min: z.number().optional(), max: z.number().optional() })
    .describe('Department size, e.g. {"name":"engineering","min":10,"max":100}' + REALTIME_ONLY_NOTE)
    .optional(),
  headcount_growth: z
    .object({ min: z.number().optional(), max: z.number().optional() })
    .describe('Headcount growth in percent' + REALTIME_ONLY_NOTE)
    .optional(),
  hiring_on_linkedin: z
    .boolean()
    .describe('Only companies actively hiring' + REALTIME_ONLY_NOTE)
    .optional(),
  linkedins_links: z
    .array(z.string())
    .describe('Specific LinkedIn company URLs. Database mode too, like company_names.')
    .optional(),
  allow_unlisted_values: z
    .boolean()
    .describe(
      "Escape hatch. This server checks headcount and company-type values, and industries for the live search, against the LinkedIn vocabularies before anything is sent or billed. Set true only when you are sure a value is valid and this server's vocabulary is out of date.",
    )
    .optional(),
};

const PAGING = {
  limit_by: z
    .number()
    .describe(
      `Rows to return this call (1–${MAX_RESULT_LIMIT}, default ${DEFAULT_RESULT_LIMIT}). You are billed per returned row, so this number IS the price of the call.`,
    )
    .optional(),
  offset_by: z.number().describe('Rows to skip (pagination).').optional(),
  limit: z.number().describe('Alias for limit_by.').optional(),
  offset: z.number().describe('Alias for offset_by.').optional(),
  timeout_ms: z.number().describe('Request timeout in milliseconds.').optional(),
  confirm_spend_usd: z
    .number()
    .describe(
      `Explicit approval for an unusually large charge. Calls whose worst case exceeds $${MAX_SPEND_PER_CALL} are refused unless this is set to at least the amount the tool reports. Only set it after the user has agreed to that number.`,
    )
    .optional(),
};

const IDENTIFY_LEAD = {
  lead_id: z
    .string()
    .describe(
      'Generect lead id from search / preview / enrich results: the most accurate identifier. Accounts with people data access only.',
    )
    .optional(),
  linkedin_url: z.string().describe('LinkedIn profile URL. Accounts with people data access only.').optional(),
  first_name: z.string().describe('First name (name+domain mode).').optional(),
  last_name: z.string().describe('Last name (name+domain mode).').optional(),
  domain: z.string().describe('Company domain without protocol, e.g. "stripe.com" (name+domain mode).').optional(),
};

/** One-of identifier resolution of generate_email. */
function leadIdentifier(args: any): Record<string, unknown> {
  if (args?.lead_id) return { lead_id: String(args.lead_id) };
  if (args?.linkedin_url) return { linkedin_url: String(args.linkedin_url) };
  if (args?.first_name && args?.last_name && args?.domain) {
    return { first_name: args.first_name, last_name: args.last_name, domain: args.domain };
  }
  throw Object.assign(
    new Error('Provide exactly one identifier: lead_id, or linkedin_url, or first_name + last_name + domain.'),
    { status: 400 },
  );
}

export function registerTools(
  server: McpServer,
  fetcher: Fetcher,
  apiBase: string,
  apiKey: string,
  /** Set where nobody has to be signed in (src/guest.ts): one tool, and no key of the caller. */
  guest?: GuestCaller,
) {
  const registrar = createRegistrar(server, guest !== undefined);
  async function resolveAuthHeader(extra: any): Promise<string> {
    const header = requestHeader(extra, 'authorization');
    const parsed = parseAuthHeader(header);

    if (!parsed) {
      const fallback = apiKey || '';
      if (!fallback) {
        throw new Error('Authorization header is required');
      }
      return toAuthHeader(fallback);
    }

    if (parsed.kind === 'token') {
      return toAuthHeader(parsed.apiKey);
    }

    const payload = await verifyAccessToken(parsed.jwt);
    if (!payload) {
      throw new Error('Invalid or expired access token');
    }
    // extractApiToken may return either shape: tokens minted before the
    // canonical form was fixed carry the `Token ` prefix inside the JWT.
    return toAuthHeader(extractApiToken(payload));
  }
  const defaultTimeoutMs = Number(process.env.GENERECT_TIMEOUT_MS || '300000');
  const timeoutOf = (args: any) => Number(args?.timeout_ms ?? defaultTimeoutMs);

  const priceBook = (authorization: string, headers: Record<string, string>) =>
    fetchPriceBook(fetcher, apiBase, authorization, headers);

  // Does the caller's account have people data? (src/access.ts)
  const access = createAccountAccess(fetcher, apiBase);
  // Company tools ask while their own API call runs: users/me is free and cached per key
  // for 5 minutes (tools/list usually filled it already). Only a known "no people data"
  // changes a result: the view then offers no people search, and count_companies quotes
  // no people prices. A failed lookup changes nothing; the API still refuses people calls.
  const noPeopleData = (authorization: string): Promise<boolean> =>
    access.leadsOff(authorization).then(
      leadsOff => leadsOff === true,
      () => false,
    );
  // Whether ai_company_search is the company search of the account: search_companies is not listed to it (PVP-96).
  const descriptionSearch = createDescriptionSearchAccess(fetcher, apiBase);
  const aiSearchOnly = async (authorization: string, noPeople: Promise<boolean>): Promise<boolean> =>
    (await noPeople) && (await descriptionSearch.isOpen(authorization)) === true;
  const peopleDataFlag = (noPeople: boolean) => (noPeople ? { people_data: false } : {});

  // =========================================================================
  // FREE PRE-FLIGHT — the tools an agent should reach for first
  // =========================================================================

  // 1. count_leads
  loggedTool(
    registrar,
    'count_leads',
    `How many people match an ICP, and what pulling them would cost at this account's prices. Available to accounts with people data access. ${priceTag('count_database')} It sizes an audience without paying per row, ahead of search_leads. A realtime count is not free ($${listPrice('count_realtime')} flat at the Tier 0 list price); it runs only when mode:"realtime" is passed explicitly.`,
    {
      ...LEAD_FILTERS,
      ...LEGACY_LEAD_SHAPE,
      company_filters: z
        .object(COMPANY_FILTERS)
        .partial()
        .describe(
          'Optional: count leads only at companies matching these company filters (a two-level ICP). Still free in database mode.',
        )
        .optional(),
      mode: modeParam('you only need a size estimate'),
      timeout_ms: PAGING.timeout_ms,
    },
    async (args, extra) => {
      try {
        const Authorization = await resolveAuthHeader(extra);
        const headers = apiHeaders(Authorization);
        const mode: Mode = args?.mode ?? 'auto';
        const leadFilters = toFilters(args);
        const companyFilters = args?.company_filters;
        const twoLevel = companyFilters && Object.keys(companyFilters).length > 0;
        const body = twoLevel
          ? { company_search_criteria: companyFilters, lead_search_criteria: leadFilters }
          : leadFilters;
        const path = twoLevel ? 'company-leads' : 'leads';
        const dbUrl = `${apiBase}${V1}/search/database/${path}/count/`;
        const rtUrl = `${apiBase}${V1}/search/realtime/${path}/count/`;

        const gate = gateVocabulary(args, leadFilters, companyFilters);
        if (gate.blocking.length > 0) return vocabularyBlocked(gate.blocking);
        const warnings = gate.warnings.length > 0 ? gate.warnings : undefined;

        // There is no realtime counterpart for the two-level count — the API has
        // /search/realtime/company-leads/ but no .../count/ (verified: 404, $0).
        if (mode === 'realtime' && twoLevel) {
          return result({
            results_count: null,
            mode: 'none',
            cost: { operation: 'none', amount_charged_usd: 0, billed: 'nothing was sent' },
            vocabulary_warnings: warnings,
            why: 'A realtime count for a two-level (company + lead) ICP does not exist in the API; only the database one does.',
            options: [
              'Drop mode:"realtime" to get the free cached count for the same two-level ICP.',
              'Count the two levels separately: count_companies for the accounts, then count_leads without company_filters for the people.',
            ],
          });
        }

        if (mode === 'realtime') {
          const data = await callApi(
            fetcher,
            rtUrl,
            { method: 'POST', headers, body: JSON.stringify(body) },
            timeoutOf(args),
          );
          const book = await priceBook(Authorization, headers);
          return result({
            results_count: data?.data?.results_count ?? data?.data?.count ?? null,
            mode: 'realtime',
            deprecated_params_ignored: legacyUsed(args),
            vocabulary_warnings: warnings,
            cost: receipt('count_realtime', data),
            next_step_estimate: estimateBlock(book, 'realtime', data?.data?.results_count),
            ...countAdvice(data, data?.data?.results_count ?? data?.data?.count ?? null),
          });
        }

        // Free path. If the filters cannot run here, DON'T silently spend $0.04
        // on a live count — say what it would take and let the caller decide.
        try {
          const data = await callApi(
            fetcher,
            dbUrl,
            { method: 'POST', headers, body: JSON.stringify(body) },
            timeoutOf(args),
          );
          const count = data?.data?.results_count ?? data?.data?.count ?? null;
          const book = await priceBook(Authorization, headers);
          return result({
            results_count: count,
            mode: 'database',
            deprecated_params_ignored: legacyUsed(args),
            vocabulary_warnings: warnings,
            cost: receipt('count_database', data),
            next_step_estimate: estimateBlock(book, 'database', count),
            ...countAdvice(
              data,
              count,
              'Zero matches. Do NOT run a paid search. Loosen a filter (drop the narrowest one first) or try mode:"realtime", which has a bigger index and more filters.',
            ),
          });
        } catch (err: any) {
          const blocked = unsupportedFilters(err?.detail);
          if (mode === 'auto' && blocked.length > 0) {
            const book = await priceBook(Authorization, headers);
            return result({
              results_count: null,
              mode: 'none',
              cost: { operation: 'count_database', amount_charged_usd: 0, billed: 'nothing was charged' },
              needs_realtime: blocked,
              why: `These filters do not exist in the free cached index: ${blocked.join(', ')}.`,
              options: [
                `Drop ${blocked.join('/')} and call again for a free count.`,
                `Call again with mode:"realtime" to count live. That costs about $${round(book.prices.count_realtime)} for the count alone, before any rows.`,
              ],
            });
          }
          throw err;
        }
      } catch (err: unknown) {
        return apiError(err);
      }
    },
  );

  // 2. count_companies
  loggedTool(
    registrar,
    'count_companies',
    `How many companies match an ICP (industry, size, location, company type), and what pulling them would cost at this account's prices. ${priceTag('count_database')} It sizes a market without paying per row, ahead of search_companies. A realtime count is not free ($${listPrice('count_realtime')} flat at the Tier 0 list price); it runs only when mode:"realtime" is passed explicitly.`,
    {
      ...COMPANY_FILTERS,
      ...LEGACY_COMPANY_SHAPE,
      mode: modeParam('you only need a size estimate', LISTED_NAMES_ONLY),
      timeout_ms: PAGING.timeout_ms,
    },
    async (args, extra) => {
      let asked: VocabularyProblem[] = [];
      try {
        const Authorization = await resolveAuthHeader(extra);
        const headers = apiHeaders(Authorization);
        const mode: Mode = args?.mode ?? 'auto';
        const body = toFilters(args);
        const dbUrl = `${apiBase}${V1}/search/database/companies/count/`;
        const rtUrl = `${apiBase}${V1}/search/realtime/companies/count/`;

        const gate = gateCompanyVocabulary(args, body);
        asked = gate.asked;
        if (gate.blocking.length > 0) return vocabularyBlocked(gate.blocking);
        const warnings = gate.warnings.length > 0 ? gate.warnings : undefined;
        const noPeople = noPeopleData(Authorization);

        if (mode === 'realtime') {
          const data = await callApi(
            fetcher,
            rtUrl,
            { method: 'POST', headers, body: JSON.stringify(body) },
            timeoutOf(args),
          );
          const book = await priceBook(Authorization, headers);
          return result({
            results_count: data?.data?.results_count ?? null,
            mode: 'realtime',
            deprecated_params_ignored: legacyUsed(args),
            vocabulary_warnings: warnings,
            cost: receipt('count_realtime', data),
            next_step_estimate: estimateBlock(book, 'realtime', data?.data?.results_count, {
              people: !(await noPeople),
              aiSearch: await aiSearchOnly(Authorization, noPeople),
            }),
            ...countAdvice(data, data?.data?.results_count ?? null),
          });
        }
        try {
          const data = await callApi(
            fetcher,
            dbUrl,
            { method: 'POST', headers, body: JSON.stringify(body) },
            timeoutOf(args),
          );
          const count = data?.data?.results_count ?? null;
          const book = await priceBook(Authorization, headers);
          return result({
            results_count: count,
            mode: 'database',
            cost: receipt('count_database', data),
            next_step_estimate: estimateBlock(book, 'database', count, {
              people: !(await noPeople),
              aiSearch: await aiSearchOnly(Authorization, noPeople),
            }),
            ...countAdvice(
              data,
              count,
              'Zero matches. Loosen a filter or try mode:"realtime" before paying for anything.',
            ),
          });
        } catch (err: any) {
          const blocked = unsupportedFilters(err?.detail);
          if (mode === 'auto' && blocked.length > 0) {
            const book = await priceBook(Authorization, headers);
            return result({
              results_count: null,
              mode: 'none',
              cost: { operation: 'count_database', amount_charged_usd: 0, billed: 'nothing was charged' },
              needs_realtime: blocked,
              why: `These filters do not exist in the free cached index: ${blocked.join(', ')}.`,
              options: [
                `Drop ${blocked.join('/')} and call again for a free count.`,
                `Call again with mode:"realtime": about $${round(book.prices.count_realtime)} for the count alone.`,
              ],
            });
          }
          throw err;
        }
      } catch (err: unknown) {
        return refusedWithoutHints(err, asked) ?? apiError(err);
      }
    },
  );

  // 3. get_balance
  loggedTool(
    registrar,
    'get_balance',
    `Account balance, month-to-date usage and this account's own per-operation prices. ${priceTag('count_database')} balance_usd is the wallet; grants_usd is bonus and plan credit in dollars (sign-up bonus, perks, plan allowance), reported apart. On a credit plan, plan_credits gives the plan in its own credits: credits_per_month, credits_spent and credits_remaining this period, renews_at, extra_usage (whether the wallet pays once the credits are spent), pays_for_api (whether API calls such as generate_email and validate_email spend these credits first) and weekly_search_rows (free full database search rows left this week; null when the plan has none). An account can work while balance_usd is near zero when its plan pays: judge by plan_credits, not by the wallet alone. Grants are spent only on the operations each one covers: a promo perk may not pay for API calls, so the figures do not add up to what the account can spend. Useful before a batch of paid work (what the user can afford) and after it (what was spent). These are the account's real rates; prices in tool descriptions are list prices.`,
    {
      include_transactions: z
        .number()
        .describe('Also return the N most recent transactions (each shows the operation type and dollar amount).')
        .optional(),
      include_prices: z.boolean().describe("Include this account's per-operation prices. Default true.").optional(),
      include_usage: z
        .boolean()
        .describe('Also return the month-to-date credit usage broken down by operation type. Free.')
        .optional(),
      include_token_analytics: z
        .boolean()
        .describe(
          'Also return per-API-token request counts for the last 30 days (by endpoint and status). Free. Useful for answering "which integration is making these calls?".',
        )
        .optional(),
      timeout_ms: PAGING.timeout_ms,
    },
    async (args, extra) => {
      try {
        const Authorization = await resolveAuthHeader(extra);
        const headers = apiHeaders(Authorization);
        const [account, noPeople] = await Promise.all([
          callApi(fetcher, `${apiBase}${V1}/accounts/me/`, { method: 'GET', headers }, timeoutOf(args)),
          noPeopleData(Authorization),
        ]);
        const out: Record<string, unknown> = {
          email: account?.data?.email ?? null,
          ...accountMoney(account?.data, noPeople),
          cost: { operation: 'account', amount_charged_usd: 0, billed: 'free endpoint' },
        };
        if (args?.include_prices !== false) {
          const book = await priceBook(Authorization, headers);
          out.your_prices_usd = accountPrices(book, noPeople);
          // A contract account has its own prices and no spend tier (PRO-1666).
          out.prices_source = !book.account_specific
            ? 'published list prices (could not read the account tier)'
            : noPeople
              ? 'account prices'
              : book.tiered
                ? `account tier ${book.tier ?? '?'}: these are the numbers to quote to the user`
                : 'account prices (negotiated, no spend tier): these are the numbers to quote to the user';
        }
        const n = Number(args?.include_transactions ?? 0);
        if (n > 0) {
          const txns = await callApi(
            fetcher,
            `${apiBase}${V1}/accounts/transactions/?limit=${Math.min(100, Math.max(1, Math.floor(n)))}`,
            { method: 'GET', headers },
            timeoutOf(args),
          );
          out.recent_transactions = txns?.data?.transactions ?? txns?.data ?? null;
        }
        if (args?.include_usage === true) {
          const usage = await callApi(
            fetcher,
            `${apiBase}${V1}/accounts/usage/`,
            { method: 'GET', headers },
            timeoutOf(args),
          );
          out.usage = usage?.data ?? null;
        }
        if (args?.include_token_analytics === true) {
          const analytics = await callApi(
            fetcher,
            `${apiBase}${V1}/accounts/tokens/analytics/`,
            { method: 'GET', headers },
            timeoutOf(args),
          );
          out.token_analytics = analytics?.data ?? null;
        }
        return result(out);
      } catch (err: unknown) {
        return apiError(err);
      }
    },
  );

  // =========================================================================
  // PAID SEARCH
  // =========================================================================

  // 4. search_leads
  loggedTool(
    registrar,
    'search_leads',
    `People matching an ICP (job title, seniority, location, employer). Available to accounts with people data access. Free by default while the account has free thin rows left today (a daily quota; detail "thin" guarantees $0). detail "full" is ${priceTag('search_database').replace(/^Billable: /, 'billable: ')} Realtime, and an automatic escalation to it, are billed per row too. count_leads gives the size for free. Rows carry no email; generate_email accepts a row's lead id. Ordering is not stable, so pages are fetched by passing the ids already returned in exclude_ids rather than by offset.`,
    {
      ...LEAD_FILTERS,
      ...LEGACY_LEAD_SHAPE,
      company_filters: z
        .object(COMPANY_FILTERS)
        .partial()
        .describe(
          'Optional: only return leads at companies matching these filters (two-level ICP). A list of target accounts goes here as company_names or linkedins_links: one call for the whole list, thin and free by default like any database search.',
        )
        .optional(),
      mode: modeParam('freshness is not critical'),
      detail: detailParam('lead'),
      compact: compactParam('lead'),
      ...PAGING,
    },
    async (args, extra) => {
      try {
        const Authorization = await resolveAuthHeader(extra);
        const headers = apiHeaders(Authorization);
        const leadFilters = toFilters(args);
        const rows = clampLimit(leadFilters);
        const companyFilters = args?.company_filters;
        const twoLevel = companyFilters && Object.keys(companyFilters).length > 0;
        const path = twoLevel ? 'company-leads' : 'leads';

        const gate = gateVocabulary(args, leadFilters, companyFilters);
        if (gate.blocking.length > 0) return vocabularyBlocked(gate.blocking);

        const detail = resolveDetail(args);
        if (detail.conflict) return notSent(detail.conflict);

        const book = await priceBook(Authorization, headers);
        // Price the worst case in the mode we are most likely to end up in.
        const likelyOp: Operation =
          (args?.mode ?? 'auto') === 'realtime' ? 'search_realtime' : detail.thin ? 'search_thin' : 'search_database';
        const overCeiling = spendCeiling(book, likelyOp, rows, args);
        if (overCeiling) return overCeiling;
        // In the two-level shape the row limit belongs to the lead criteria.
        const body = twoLevel
          ? { company_search_criteria: companyFilters, lead_search_criteria: leadFilters }
          : leadFilters;

        const { data, mode, escalated_because, stopped, thin_unavailable } = await withProgress(
          extra,
          'search_leads',
          () =>
            callWithMode(fetcher, {
              // An explicit thin asks for $0: it never escalates to the billed live endpoint.
              mode: detail.explicit ? 'database' : (args?.mode ?? 'auto'),
              dbUrl: `${apiBase}${V1}/search/database/${path}/`,
              rtUrl: `${apiBase}${V1}/search/realtime/${path}/`,
              body: detail.thin ? { ...(body as object), detail: 'thin' } : body,
              rtBody: body,
              beforeEscalate: () => spendCeiling(book, 'search_realtime', rows, args),
              ...(detail.defaulted
                ? { fullBody: body, beforeFull: () => spendCeiling(book, 'search_database', rows, args) }
                : {}),
              headers,
              timeoutMs: timeoutOf(args),
            }),
        );
        if (stopped) return stopped;

        const leads: any[] = data?.data?.leads ?? data?.data ?? [];
        const compact = args?.compact !== false;
        return result({
          returned: Array.isArray(leads) ? leads.length : 0,
          results_count: data?.data?.results_count ?? null,
          requested_rows: rows,
          mode,
          deprecated_params_ignored: legacyUsed(args),
          ...(escalated_because
            ? {
                escalated_to_realtime_because: escalated_because,
                escalation_note:
                  'These filters do not exist in the cheaper cached index, so this call ran live and cost more per row. Tell the user if they care about cost.',
              }
            : {}),
          vocabulary_warnings: gate.warnings.length > 0 ? gate.warnings : undefined,
          cost: receipt(searchOp(mode, servedThin(mode, detail.thin, data, thin_unavailable)), data),
          ...thinFacts(mode, servedThin(mode, detail.thin, data, thin_unavailable), data, thin_unavailable),
          ...weeklyFacts(data),
          ...listNote(data),
          leads: Array.isArray(leads) ? (compact ? leads.map(compactLead) : leads) : leads,
          next_page_args: nextPageArgs(args, Array.isArray(leads) ? leads : []),
        });
      } catch (err: unknown) {
        return apiError(err);
      }
    },
  );

  // 5. search_companies
  loggedTool(
    registrar,
    'search_companies',
    `Companies matching an ICP: industry, headcount, HQ location, company type, technologies. Free by default while the account has free thin rows left today (a daily quota; detail "thin" guarantees $0). Thin rows carry no domain; enrich_company returns it, and the domain is what generate_email takes with a person's name. detail "full" is ${priceTag('search_database').replace(/^Billable: /, 'billable: ')} Realtime is billed per row too. count_companies sizes the result for free first. headcount_range is a snapshot taken when the record was indexed and can lag the company's current size; the filter itself is applied at query time.`,
    {
      ...COMPANY_FILTERS,
      ...LEGACY_COMPANY_SHAPE,
      mode: modeParam('freshness is not critical', LISTED_NAMES_ONLY),
      detail: detailParam('company'),
      compact: compactParam('company'),
      ...PAGING,
    },
    async (args, extra) => {
      let asked: VocabularyProblem[] = [];
      try {
        const Authorization = await resolveAuthHeader(extra);
        const headers = apiHeaders(Authorization);
        const body = toFilters(args);
        const rows = clampLimit(body);

        const gate = gateCompanyVocabulary(args, body);
        asked = gate.asked;
        if (gate.blocking.length > 0) return vocabularyBlocked(gate.blocking);

        const noPeople = await noPeopleData(Authorization);
        // These accounts are told that rows are free unless whole records are asked for (leads-off-texts.ts),
        // so a search never goes on with billed rows by itself once the free ones of the day are used up.
        const detail = resolveDetail(noPeople && !args?.detail && !args?.mode ? { ...args, detail: 'thin' } : args);
        if (detail.conflict) return notSent(detail.conflict);

        const book = await priceBook(Authorization, headers);
        const likelyOp: Operation =
          (args?.mode ?? 'auto') === 'realtime' ? 'search_realtime' : detail.thin ? 'search_thin' : 'search_database';
        const overCeiling = spendCeiling(book, likelyOp, rows, args);
        if (overCeiling) return overCeiling;

        const { data, mode, escalated_because, stopped, thin_unavailable } = await withProgress(
          extra,
          'search_companies',
          () =>
            callWithMode(fetcher, {
              // An explicit thin asks for $0: it never escalates to the billed live endpoint.
              mode: detail.explicit ? 'database' : (args?.mode ?? 'auto'),
              dbUrl: `${apiBase}${V1}/search/database/companies/`,
              rtUrl: `${apiBase}${V1}/search/realtime/companies/`,
              body: detail.thin ? { ...body, detail: 'thin' } : body,
              rtBody: body,
              beforeEscalate: () => spendCeiling(book, 'search_realtime', rows, args),
              ...(detail.defaulted
                ? { fullBody: body, beforeFull: () => spendCeiling(book, 'search_database', rows, args) }
                : {}),
              headers,
              timeoutMs: timeoutOf(args),
            }),
        );
        if (stopped) return stopped;
        const companies: any[] = data?.data?.companies ?? data?.data ?? [];
        const compact = args?.compact !== false;
        return result({
          returned: Array.isArray(companies) ? companies.length : 0,
          results_count: data?.data?.results_count ?? null,
          requested_rows: rows,
          mode,
          deprecated_params_ignored: legacyUsed(args),
          ...(escalated_because
            ? {
                escalated_to_realtime_because: escalated_because,
                escalation_note: 'Ran live because those filters are realtime-only, so this cost more per row.',
              }
            : {}),
          vocabulary_warnings: gate.warnings.length > 0 ? gate.warnings : undefined,
          cost: receipt(searchOp(mode, servedThin(mode, detail.thin, data, thin_unavailable)), data),
          ...thinFacts(mode, servedThin(mode, detail.thin, data, thin_unavailable), data, thin_unavailable),
          ...weeklyFacts(data),
          ...listNote(data),
          companies: Array.isArray(companies) ? (compact ? companies.map(compactCompany) : companies) : companies,
          next_page_args: nextPageArgs(args, Array.isArray(companies) ? companies : []),
          ...peopleDataFlag(noPeople),
        });
      } catch (err: unknown) {
        return refusedWithoutHints(err, asked) ?? apiError(err);
      }
    },
  );

  // 5b. ai_company_search (PVP-20, listed only to chosen accounts: src/access.ts)
  loggedTool(
    registrar,
    'ai_company_search',
    `${AI_SEARCH_DESCRIPTION} The answer is companies and never people: a request for people by role, at companies of any kind, is what search_leads finds. \`cost\` says what the call charged.` +
      (guest ? GUEST_SEARCH_TAIL : ''),
    {
      query: z
        .string()
        .min(1)
        .max(2000)
        .describe('The companies wanted, in plain words. Not needed with search_id.')
        .optional(),
      matches: z
        .number()
        .int()
        .min(1)
        .max(MAX_MATCHES)
        .describe(
          `How many companies that fit are wanted (1 to ${MAX_MATCHES}, default ${DEFAULT_MATCHES}). One answer holds up to ${ANSWER_HOLDS}.`,
        )
        .optional(),
      search_id: z
        .string()
        .max(100)
        .describe('The request_id of an earlier answer: brings the next companies of that search, without repeats.')
        .optional(),
      filters: z
        .record(z.string(), z.unknown())
        .describe(
          'Exact filters used as given instead of the ones read from the query: `filters` of an answer, changed. Lists: countries, locations (cities and regions), industries, headcounts ("51-200"), company_types, company_names, and exclude_countries, exclude_locations, exclude_industries; founded_year is {min, max}. Changed filters are a new search.',
        )
        .optional(),
      check_websites: z
        .boolean()
        .describe(
          `Whether each company is checked on its website. Default true; false is a quick list of up to ${MAX_LISTED} companies, without verdicts.`,
        )
        .optional(),
      limit_by: z
        .number()
        .int()
        .min(1)
        .max(MAX_LISTED)
        .describe('DEPRECATED: matches. How many companies to return.')
        .optional(),
      offset_by: z.number().int().min(0).describe('DEPRECATED: search_id. Where a new search starts.').optional(),
      ...(guest?.sessionless
        ? {
            session: z
              .string()
              .describe('`guest.session` of the previous answer: keeps the searches of one conversation together.')
              .optional(),
          }
        : {}),
      timeout_ms: PAGING.timeout_ms,
    },
    async (args, extra) => {
      const query = args?.query?.trim();
      if (!query && !args?.search_id) {
        return {
          ...result({
            error: 'Neither query nor search_id was given.',
            next_step:
              'Nothing was sent. query is the companies wanted, in plain words; search_id is the request_id of an earlier answer.',
          }),
          isError: true,
        } as any;
      }
      const visit = guest?.visit(args?.session, requestMeta(extra)?.['openai/subject']);
      try {
        const Authorization = visit?.authorization ?? (await resolveAuthHeader(extra));
        const headers = apiHeaders(Authorization);
        const wanted: number = args?.matches ?? args?.limit_by ?? DEFAULT_MATCHES;
        const post = (path: string, body?: unknown) => {
          // the search is the guest's; a check goes to the API as the account's
          const own = path ? undefined : visit;
          return callApi(
            fetcher,
            `${apiBase}${DESCRIPTION_SEARCH_PATH}${own?.path ?? ''}${path}`,
            body === undefined
              ? { headers }
              : { method: 'POST', headers: { ...headers, ...own?.headers }, body: JSON.stringify(body) },
            timeoutOf(args),
          );
        };
        const session = visit?.session ? { session: visit.session } : {};
        // Hosts keep the output schema with the tool list, and a field it does not know fails their check. Who sends
        // one of the new parameters has the new list.
        const counts = (found: Found) =>
          args?.matches !== undefined || args?.search_id ? { matched: found.matched, checked: found.checked } : {};

        if (args?.check_websites === false) {
          const size = Math.min(wanted, MAX_LISTED);
          const listed = args?.search_id
            ? await nextPage(post, args.search_id, size)
            : await post('', {
                query,
                limit_by: size,
                offset_by: args?.offset_by ?? 0,
                ...(args?.filters ? { filters: args.filters } : {}),
              });
          const data = listed?.data ?? {};
          const companies: any[] = Array.isArray(data.companies) ? data.companies : [];
          const searchId = args?.search_id ?? data.request_id;
          return result({
            ...readAs(data),
            request_id: searchId,
            ...(data.message ? { message: data.message } : {}),
            ...(visit ? { guest: visit.receipt(listed?.meta?.guest) } : {}),
            returned: companies.length,
            cost: chargedBy(listed),
            companies: companies.map(company => describedCompany(company, undefined)),
            ...(data.has_more
              ? { next_page_args: { search_id: searchId, matches: wanted, check_websites: false, ...session } }
              : {}),
          });
        }

        return await withProgress(extra, 'ai_company_search', async say => {
          const found = await findMatches(
            post,
            { query, filters: args?.filters, offset: args?.offset_by, searchId: args?.search_id, want: wanted },
            // every page is one of the free searches of the day, so a guest gets one in a call
            { say, onlyOnePage: Boolean(visit?.path) },
          );
          const data = found.first ?? {};
          const receipt = visit ? { guest: visit.receipt(found.answers[0]?.meta?.guest) } : {};
          if (found.stop === 'declined') {
            return result({
              ...readAs(data),
              request_id: found.searchId,
              ...(data.message ? { message: data.message } : {}),
              ...receipt,
              returned: 0,
              cost: chargedBy(...found.answers),
              companies: [],
            });
          }
          const described = found.rows
            .map(({ company, check }) => describedCompany(company, check?.stopped ? undefined : check))
            .sort((a, b) => likelihood(b) - likelihood(a));
          // What does not fit is counted, not listed. The ones nobody read come last: the search will not bring them again.
          const companies = [
            ...described.filter(company => company.verdict === 'match'),
            ...described.filter(company => company.verdict === 'unsure').slice(0, MAX_UNSURE),
            ...described.filter(company => !('verdict' in company)),
          ];
          const missing = wanted - found.matched;
          const goesOn = !['over', 'credits', 'limit'].includes(found.stop);
          return result({
            ...readAs(data),
            request_id: found.searchId,
            message: [data.message, said(found, wanted)].filter(Boolean).join(' ') || undefined,
            ...receipt,
            returned: companies.length,
            ...counts(found),
            cost: chargedBy(...found.answers),
            companies,
            ...notChecked(found),
            ...(goesOn
              ? { next_page_args: { search_id: found.searchId, matches: missing > 0 ? missing : wanted, ...session } }
              : {}),
          });
        });
      } catch (err: any) {
        // a 404 with search_id is about that search
        const refusal = err?.status === 404 && args?.search_id ? null : visit?.refusal(err);
        if (refusal) return { ...result(refusal), isError: true } as any;
        // The API's 404 here is not "nothing found": the search is not open for this account, or it is not its own.
        if (err?.status === 404) {
          return {
            ...result(
              args?.search_id
                ? {
                    error: 'There is no such search on this account.',
                    status: 404,
                    next_step: 'Nothing was charged. A new search takes query instead of search_id.',
                  }
                : {
                    error: 'The company search by description is not available on this account.',
                    status: 404,
                    next_step:
                      'Nothing was charged. search_companies finds companies by industry, size, location and type.',
                  },
            ),
            isError: true,
          } as any;
        }
        return apiError(err);
      }
    },
  );

  // 6. preview_leads
  loggedTool(
    registrar,
    'preview_leads',
    `A low-cost sample of the people behind a count, before a full search. Available to accounts with people data access. ${priceTag('preview')} Preview rows carry a Generect \`id\` that enrich_lead and generate_email accept. By the API contract preview rows are masked (no LinkedIn URL, domain or email); an account that gets more than that cannot rely on it.`,
    {
      ...LEAD_FILTERS,
      ...LEGACY_LEAD_SHAPE,
      company_filters: z
        .object(COMPANY_FILTERS)
        .partial()
        .describe('Optional company-level filters for a two-level ICP.')
        .optional(),
      compact: compactParam('lead'),
      count_only: z
        .boolean()
        .describe(
          'Return just how many leads the preview index holds for these filters and spend nothing. Free. This is a second opinion on count_leads: preview and cached search are different indexes and can disagree.',
        )
        .optional(),
      limit_by: PAGING.limit_by,
      offset_by: PAGING.offset_by,
      limit: PAGING.limit,
      timeout_ms: PAGING.timeout_ms,
      confirm_spend_usd: PAGING.confirm_spend_usd,
      allow_unlisted_values: LEAD_FILTERS.allow_unlisted_values,
    },
    async (args, extra) => {
      try {
        const Authorization = await resolveAuthHeader(extra);
        const headers = apiHeaders(Authorization);
        const leadFilters = toFilters(args);
        // Preview reads limit_by from INSIDE lead_search_criteria; passing it at
        // the top level is silently ignored and returns a full page you paid for.
        const rows = clampLimit(leadFilters);
        const body: Record<string, unknown> = { lead_search_criteria: leadFilters };
        if (args?.company_filters && Object.keys(args.company_filters).length > 0) {
          body.company_search_criteria = args.company_filters;
        }

        const gate = gateVocabulary(args, leadFilters, args?.company_filters);
        if (gate.blocking.length > 0) return vocabularyBlocked(gate.blocking);
        const warnings = gate.warnings.length > 0 ? gate.warnings : undefined;

        if (args?.count_only === true) {
          const counted = await callApi(
            fetcher,
            `${apiBase}${V1}/preview/leads/count/`,
            { method: 'POST', headers, body: JSON.stringify(body) },
            timeoutOf(args),
          );
          return result({
            results_count: counted?.data?.count ?? counted?.data?.results_count ?? null,
            mode: 'preview',
            vocabulary_warnings: warnings,
            cost: receipt('count_database', counted),
            ...listNote(counted),
          });
        }

        const book = await priceBook(Authorization, headers);
        const overCeiling = spendCeiling(book, 'preview', rows, args);
        if (overCeiling) return overCeiling;

        const data = await callApi(
          fetcher,
          `${apiBase}${V1}/preview/leads/`,
          { method: 'POST', headers, body: JSON.stringify(body) },
          timeoutOf(args),
        );
        const leads: any[] = data?.data?.leads ?? data?.data ?? [];
        const compact = args?.compact !== false;
        // Defensive: if the API ignores the row cap, don't hand the model a page
        // of rows the caller never asked to pay for.
        const trimmed = Array.isArray(leads) ? leads.slice(0, rows) : leads;
        return result({
          returned: Array.isArray(trimmed) ? trimmed.length : 0,
          requested_rows: rows,
          deprecated_params_ignored: legacyUsed(args),
          ...(Array.isArray(leads) && leads.length > rows
            ? {
                api_returned_more_than_requested: leads.length,
                ...listNote(data, 'Extra rows were trimmed locally.'),
              }
            : listNote(data)),
          vocabulary_warnings: warnings,
          cost: receipt('preview', data),
          leads: Array.isArray(trimmed) ? (compact ? trimmed.map(compactLead) : trimmed) : trimmed,
          next_page_args: nextPageArgs(args, Array.isArray(trimmed) ? trimmed : []),
        });
      } catch (err: unknown) {
        return apiError(err);
      }
    },
  );

  // =========================================================================
  // ENRICH / CONTACT DATA
  // =========================================================================

  // 7. enrich_lead
  loggedTool(
    registrar,
    'enrich_lead',
    `Full profile for one known person, by Generect id, LinkedIn URL or work email (reverse lookup). Available to accounts with people data access. ${priceTag('enrich_database')} Not found costs nothing. The \`id\` from a search or preview result is the most accurate identifier. start_bulk_job handles many people at once.`,
    {
      id: z.string().describe('Generect lead id from search/preview.').optional(),
      linkedin_url: z.string().describe('LinkedIn profile URL.').optional(),
      email: z.string().describe('Work email, for reverse lookup.').optional(),
      mode: modeParam('a record from the last 12 months is good enough'),
      compact: compactParam('lead'),
      timeout_ms: PAGING.timeout_ms,
    },
    async (args, extra) => {
      try {
        const Authorization = await resolveAuthHeader(extra);
        const headers = apiHeaders(Authorization);
        const identifiers = ['id', 'linkedin_url', 'email'].filter(k => args?.[k]);
        if (identifiers.length !== 1) {
          throw Object.assign(new Error('Provide exactly ONE of: id, linkedin_url, email.'), { status: 400 });
        }
        const body = { [identifiers[0]]: args[identifiers[0]] };
        const { data, mode } = await callWithMode(fetcher, {
          mode: args?.mode ?? 'auto',
          dbUrl: `${apiBase}${V1}/enrich/database/lead/`,
          rtUrl: `${apiBase}${V1}/enrich/realtime/lead/`,
          body,
          headers,
          timeoutMs: timeoutOf(args),
        });
        const lead = data?.data ?? null;
        return result({
          found: !!lead,
          mode,
          cost: receipt(mode === 'database' ? 'enrich_database' : 'enrich_realtime', data),
          lead: lead && args?.compact !== false ? compactPerson(lead) : lead,
        });
      } catch (err: unknown) {
        return apiError(err);
      }
    },
  );

  // 8. enrich_company
  loggedTool(
    registrar,
    'enrich_company',
    `Full company record for one known company, by Generect id, LinkedIn URL, domain or name: domain, website, industry, headcount, HQ location. ${priceTag('enrich_database')} Not found costs nothing. Domain is the most reliable identifier after id; name matching is fuzzy.`,
    {
      id: z.string().describe('Generect company id.').optional(),
      linkedin_url: z.string().describe('LinkedIn company page URL.').optional(),
      domain: z.string().describe('Company domain without protocol, e.g. "stripe.com".').optional(),
      name: z.string().describe('Company name (fuzzy match).').optional(),
      mode: modeParam('a recent cached record is good enough'),
      compact: compactParam('company'),
      timeout_ms: PAGING.timeout_ms,
    },
    async (args, extra) => {
      try {
        const Authorization = await resolveAuthHeader(extra);
        const headers = apiHeaders(Authorization);
        const identifiers = ['id', 'linkedin_url', 'domain', 'name'].filter(k => args?.[k]);
        if (identifiers.length !== 1) {
          throw Object.assign(new Error('Provide exactly ONE of: id, linkedin_url, domain, name.'), { status: 400 });
        }
        const body = { [identifiers[0]]: args[identifiers[0]] };
        const noPeople = noPeopleData(Authorization);
        const { data, mode } = await callWithMode(fetcher, {
          mode: args?.mode ?? 'auto',
          dbUrl: `${apiBase}${V1}/enrich/database/company/`,
          rtUrl: `${apiBase}${V1}/enrich/realtime/company/`,
          body,
          headers,
          timeoutMs: timeoutOf(args),
        });
        const company = data?.data ?? null;
        return result({
          found: !!company,
          mode,
          cost: receipt(mode === 'database' ? 'enrich_database' : 'enrich_realtime', data),
          company: company && args?.compact !== false ? compactCompany(company) : company,
          ...peopleDataFlag(await noPeople),
        });
      } catch (err: unknown) {
        return apiError(err);
      }
    },
  );

  // 9. get_lead_by_url — kept as the original tool name for existing integrations
  loggedTool(
    registrar,
    'get_lead_by_url',
    `Alias of enrich_lead for a LinkedIn profile URL, kept for backwards compatibility. Available to accounts with people data access. ${priceTag('enrich_database')} enrich_lead does the same and also accepts a Generect id (the most accurate identifier) or an email for reverse lookup.`,
    {
      url: z.string().describe('LinkedIn profile URL (e.g. https://www.linkedin.com/in/username/).'),
      ...LEGACY_ENRICH_SHAPE,
      mode: modeParam('a recent cached record is good enough'),
      compact: compactParam('lead'),
      timeout_ms: PAGING.timeout_ms,
    },
    async (args, extra) => {
      try {
        const Authorization = await resolveAuthHeader(extra);
        const headers = apiHeaders(Authorization);
        const { data, mode } = await callWithMode(fetcher, {
          mode: args?.mode ?? 'auto',
          dbUrl: `${apiBase}${V1}/enrich/database/lead/`,
          rtUrl: `${apiBase}${V1}/enrich/realtime/lead/`,
          body: { linkedin_url: args.url },
          headers,
          timeoutMs: timeoutOf(args),
        });
        const lead = data?.data ?? null;
        return result({
          found: !!lead,
          mode,
          deprecated_params_ignored: legacyUsed(args),
          cost: receipt(mode === 'database' ? 'enrich_database' : 'enrich_realtime', data),
          lead: lead && args?.compact !== false ? compactPerson(lead) : lead,
        });
      } catch (err: unknown) {
        return apiError(err);
      }
    },
  );

  // 10. normalize_profile_url, and resolve_profile: its name until 0.15.0 (PRO-2469),
  // kept as an alias with the same input, handler and price so existing clients keep working.
  const PROFILE_URL_SCHEMA = {
    url: z
      .string()
      .describe(
        'A single LinkedIn person reference: profile URL of any flavour (including /in/ACwAA… and /sales/lead/…), a public identifier, an internal id (ACwAA… or ACoAA…) or an urn. Matched case-insensitively.',
      )
      .optional(),
    id: z.string().describe('Alias for `url`, with the same accepted values. Use whichever reads better.').optional(),
    profiles: z
      .array(z.string())
      .max(50)
      .describe(
        'Batch mode: 1 to 50 references, mixed freely. One row per input, in input order, each either a resolved profile or {input, error}. Duplicates are billed per row, so deduplicate first.',
      )
      .optional(),
    compact: compactParam('profile'),
    timeout_ms: PAGING.timeout_ms,
  };

  const normalizeProfileUrl = async (args: any, extra: any) => {
    try {
      const Authorization = await resolveAuthHeader(extra);
      const headers = apiHeaders(Authorization);
      const shape = (profile: any) => (args?.compact !== false ? compactProfile(profile) : profile);

      if (Array.isArray(args?.profiles) && args.profiles.length > 0) {
        const data = await callApi(
          fetcher,
          `${apiBase}${V1}/profile/resolve/bulk/`,
          { method: 'POST', headers, body: JSON.stringify({ profiles: args.profiles }) },
          timeoutOf(args),
        );
        const rows: any[] = Array.isArray(data?.data) ? data.data : [];
        return result({
          // The API's own counts, not ours: `resolved` is exactly what was billed.
          total: data?.meta?.total ?? rows.length,
          resolved: data?.meta?.resolved ?? rows.filter(r => !r?.error).length,
          cost: receipt('profile_resolve', data),
          profiles: rows.map(row => (row?.error ? { input: row.input ?? null, error: row.error } : shape(row))),
        });
      }

      const value = args?.url ?? args?.id;
      if (!value) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: 'Pass `url` (or `id`) for one profile, or `profiles` for a batch of up to 50.',
            },
          ],
        };
      }
      const data = await callApi(
        fetcher,
        `${apiBase}${V1}/profile/resolve/`,
        { method: 'POST', headers, body: JSON.stringify({ linkedin_url: value }) },
        timeoutOf(args),
      );
      const profile = data?.data ?? null;
      return result({
        found: !!profile,
        cost: receipt('profile_resolve', data),
        profile: profile ? shape(profile) : null,
      });
    } catch (err: unknown) {
      return apiError(err);
    }
  };

  loggedTool(
    registrar,
    'normalize_profile_url',
    `Converts a Sales Navigator link or an internal LinkedIn ID link (\`/in/ACwAA…\`) into the standard profile URL. Available to accounts with people data access. ${priceTag('profile_resolve')} Also accepts a public profile id or an urn. \`profiles\` (up to 50) converts a batch in one call. The \`id\` it returns is the identifier enrich_lead and generate_email accept. Returns the profile URL, ids, name and headline only (no location, company or work history; enrich_lead has those). The numeric member id is not accepted as input; it comes back as \`linkedin_id\`.`,
    PROFILE_URL_SCHEMA,
    normalizeProfileUrl,
  );

  loggedTool(
    registrar,
    'resolve_profile',
    `Alias of normalize_profile_url, kept for backwards compatibility: the same input, result and price. Available to accounts with people data access. ${priceTag('profile_resolve')}`,
    PROFILE_URL_SCHEMA,
    normalizeProfileUrl,
  );

  // 11. generate_email
  loggedTool(
    registrar,
    'generate_email',
    `Find and verify a work email from a person's first name, last name and company domain. ${priceTag('email_find')} Accounts with people data access can also name the person by lead_id or LinkedIn URL. \`candidates\` resolves several people in one call; more than 10 go to an async bulk job instead, which returns a job_id for get_bulk_job. A result's \`email_status\`, when the API sends it, says how sure the address is: \`verified\`; \`catchall_verified\` (the domain accepts any address, but Microsoft, Google or Mimecast confirmed this mailbox); \`catchall_unverified\` ("Probably valid": the domain accepts any address and nobody confirmed the mailbox). A \`catchall_unverified\` address is delivered and not billed: its amount_charged_usd is 0, and it is a likely address, not a confirmed one.`,
    {
      ...IDENTIFY_LEAD,
      middle_name: z.string().describe('Middle name (optional, improves pattern matching).').optional(),
      candidates: z
        .array(
          z
            .object({
              lead_id: z.string().optional(),
              linkedin_url: z.string().optional(),
              first_name: z.string().optional(),
              last_name: z.string().optional(),
              middle_name: z.string().optional(),
              domain: z.string().optional(),
            })
            .describe(
              'One of: {first_name,last_name,domain} | {lead_id} | {linkedin_url}; the last two for accounts with people data access.',
            ),
        )
        .describe('Batch mode. Each entry uses the same identifier rules as the single-person form.')
        .optional(),
      timeout_ms: PAGING.timeout_ms,
    },
    async (args, extra) => {
      try {
        const Authorization = await resolveAuthHeader(extra);
        const headers = apiHeaders(Authorization);
        const batch: any[] = Array.isArray(args?.candidates) ? args.candidates : [];

        // Big batches belong on the async endpoint — 50 sequential live lookups
        // would blow every client timeout.
        if (batch.length > 10) {
          const leads = batch.slice(0, 50).map(c => leadIdentifier(c));
          const data = await callApi(
            fetcher,
            `${apiBase}${V1}/email/find/bulk/`,
            { method: 'POST', headers, body: JSON.stringify({ leads }) },
            timeoutOf(args),
          );
          return result({
            mode: 'bulk',
            submitted: leads.length,
            ...(batch.length > 50 ? { dropped: batch.length - 50, note: 'Bulk accepts max 50 per request.' } : {}),
            job: data?.meta ?? data,
            next_step:
              'Poll get_bulk_job with job_type:"email_find" and this job_id; it waits while the job runs (a minute or two for 50). Do not look these people up with generate_email meanwhile: that charges them twice.',
            cost: receipt('email_find', data),
          });
        }

        const targets = batch.length > 0 ? batch : [args];
        // the first refusal for want of money, whose reason and plan numbers the agent needs (SalesAR, 28.11)
        let refusal: any = null;
        // candidates named by lead_id or LinkedIn URL on an account without people data (403 leads_off)
        let peopleRefused = 0;
        const settled = await Promise.all(
          targets.map(async t => {
            try {
              const body = leadIdentifier(t);
              if (t?.middle_name && 'first_name' in body) body.middle_name = t.middle_name;
              const data = await callApi(
                fetcher,
                `${apiBase}${V1}/email/find/`,
                { method: 'POST', headers, body: JSON.stringify(body) },
                timeoutOf(args),
              );
              return { input: body, ...(data?.data ?? {}), amount_charged_usd: data?.meta?.amount_charged ?? null };
            } catch (err: any) {
              const reason = apiReason(err?.body);
              const message = apiMessage(err?.body);
              if (err?.status === 402 && refusal === null) refusal = err;
              if (isLeadsOff(err)) peopleRefused += 1;
              return {
                input: t,
                error: String(err?.message ?? err),
                status: err?.status ?? null,
                detail: err?.detail ?? null,
                ...(reason ? { reason } : {}),
                ...(message ? { message } : {}),
              };
            }
          }),
        );
        const spent = settled.reduce((sum, r: any) => sum + (Number(r.amount_charged_usd) || 0), 0);
        // PRO-2027: the API sends email_status once "Probably valid" addresses are free, and only then
        // does the receipt say so; before that, the old rule is still the one billed.
        const statusSent = settled.some((r: any) => r && 'email_status' in r);
        const probablyValid = settled.filter((r: any) => r?.email_status === 'catchall_unverified').length;
        return result({
          requested: targets.length,
          cost: {
            operation: 'email_find',
            amount_charged_usd: round(spent),
            billed: statusSent
              ? 'per confirmed email found (a miss, and a "Probably valid" address, email_status catchall_unverified, are free)'
              : 'per valid email found (a miss is free)',
            ...(probablyValid ? { not_billed_probably_valid: probablyValid } : {}),
          },
          ...(refusal
            ? {
                refused_for_funds: settled.filter((r: any) => r?.status === 402).length,
                next_step: fundingStep(
                  typeof refusal.body?.error === 'string' ? refusal.body.error : null,
                  refusal.body?.plan_credits,
                ),
                ...(refusal.body?.plan_credits ? { plan_credits: planCredits(refusal.body.plan_credits) } : {}),
              }
            : peopleRefused
              ? {
                  refused_people_data: peopleRefused,
                  next_step: LEADS_OFF_EMAIL_STEP,
                }
              : probablyValid
                ? { note: PROBABLY_VALID_NOTE }
                : {}),
          results: settled,
        });
      } catch (err: unknown) {
        return apiError(err);
      }
    },
  );

  // 12. validate_email
  loggedTool(
    registrar,
    'validate_email',
    `Check deliverability of emails you already have. ${priceTag('email_validate')} This is the one operation where every submitted address is billed: the verdict is the deliverable. An address generate_email returned as valid is already verified, so validating it again only adds cost.`,
    {
      emails: z.array(z.string()).describe('Email addresses to validate. Each one is billed.'),
      timeout_ms: PAGING.timeout_ms,
    },
    async (args, extra) => {
      try {
        const Authorization = await resolveAuthHeader(extra);
        const headers = apiHeaders(Authorization);
        const emails = (args?.emails ?? []).filter((e: unknown) => typeof e === 'string' && e.includes('@'));
        if (emails.length === 0) throw Object.assign(new Error('Provide at least one email address.'), { status: 400 });
        const data = await callApi(
          fetcher,
          `${apiBase}${V1}/email/validate/`,
          { method: 'POST', headers, body: JSON.stringify({ emails }) },
          timeoutOf(args),
        );
        return result({
          submitted: emails.length,
          cost: receipt('email_validate', data),
          results: data?.data ?? null,
        });
      } catch (err: unknown) {
        return apiError(err);
      }
    },
  );

  // =========================================================================
  // BULK + WEBHOOKS — for scheduled / repeatable agent jobs
  // =========================================================================

  const BULK_ROUTES: Record<string, { submit: (mode: string) => string; status: string; op: Operation }> = {
    email_find: {
      submit: () => `${V1}/email/find/bulk/`,
      status: `${V1}/email/find/bulk/`,
      op: 'email_find',
    },
    enrich_leads: {
      submit: mode => `${V1}/enrich/${mode}/leads/bulk/`,
      status: `${V1}/enrich/leads/bulk/`,
      op: 'enrich_database',
    },
    enrich_companies: {
      submit: mode => `${V1}/enrich/${mode}/companies/bulk/`,
      status: `${V1}/enrich/companies/bulk/`,
      op: 'enrich_database',
    },
  };

  // PRO-2278: a bulk job reports `processed` only when it ends, so an agent polling every few seconds saw
  // `processed: 0` for a minute, took the job for stuck and looked the same people up live: billed twice.
  // While a job runs, get_bulk_job waits for it and says plainly that it is running and already paid for.
  const BULK_RUNNING = new Set(['pending', 'processing']);
  const BULK_WAIT_DEFAULT_S = 20;
  const BULK_WAIT_MAX_S = 45;
  const BULK_RUNNING_STEP =
    'Still running, not stuck: processed stays 0 until the job ends, and a job of 50 takes a minute or two (realtime enrichment longer). Its cost is already reserved. Do not look the same records up with generate_email or enrich_* while it runs: that charges them a second time. Call get_bulk_job again with the same job_id; it waits for the job itself.';
  const bulkRunning = (data: any) => BULK_RUNNING.has(String(data?.meta?.status ?? ''));

  // 14. start_bulk_job
  loggedTool(
    registrar,
    'start_bulk_job',
    'Submit up to 50 records for asynchronous processing and get a job_id back: work emails from names and company domains, or company enrichment; people enrichment is available to accounts with people data access. Billable at the same per-record rate as the single-record tool, and the whole cost is reserved at submit time: a submitted job keeps running (and charging) even if nobody polls it. Meant for a list the user has approved. get_bulk_job polls it, and a webhook (create_webhook) reports when it finishes.',
    {
      job_type: z.enum(['email_find', 'enrich_leads', 'enrich_companies']).describe('What to do with the items.'),
      items: z
        .array(z.record(z.string(), z.any()))
        .describe(
          'Max 50. email_find: {lead_id} | {linkedin_url} | {first_name,last_name,domain}. enrich_leads: {id} | {linkedin_url} | {email}. enrich_companies: {id} | {linkedin_url} | {domain} | {name}.',
        ),
      mode: z
        .enum(['database', 'realtime'])
        .describe('Enrich jobs only: cached (cheaper) or live. Default "database".')
        .optional(),
      timeout_ms: PAGING.timeout_ms,
      confirm_spend_usd: PAGING.confirm_spend_usd,
    },
    async (args, extra) => {
      try {
        const Authorization = await resolveAuthHeader(extra);
        const headers = apiHeaders(Authorization);
        const route = BULK_ROUTES[args.job_type];
        if (!route) throw Object.assign(new Error(`Unknown job_type: ${args.job_type}`), { status: 400 });
        const items = (args?.items ?? []).slice(0, 50);
        if (items.length === 0) throw Object.assign(new Error('items must not be empty.'), { status: 400 });
        const mode = args?.mode === 'realtime' ? 'realtime' : 'database';
        const isEnrich = args.job_type.startsWith('enrich_');
        const body = isEnrich
          ? { [args.job_type === 'enrich_leads' ? 'leads' : 'companies']: items }
          : { leads: items };
        const bookBefore = await priceBook(Authorization, headers);
        const opBefore: Operation = isEnrich
          ? mode === 'realtime'
            ? 'enrich_realtime'
            : 'enrich_database'
          : (route.op as Operation);
        // The whole cost is reserved at submit time, so the ceiling has to be
        // checked BEFORE the job exists — afterwards there is nothing to undo.
        const overCeiling = spendCeiling(bookBefore, opBefore, items.length, args);
        if (overCeiling) return overCeiling;

        const data = await callApi(
          fetcher,
          `${apiBase}${route.submit(mode)}`,
          { method: 'POST', headers, body: JSON.stringify(body) },
          timeoutOf(args),
        );
        const book = await priceBook(Authorization, headers);
        const op: Operation = isEnrich
          ? mode === 'realtime'
            ? 'enrich_realtime'
            : 'enrich_database'
          : (route.op as Operation);
        return result({
          job_type: args.job_type,
          submitted: items.length,
          ...(args.items?.length > 50 ? { dropped: args.items.length - 50 } : {}),
          ...(isEnrich ? { mode } : {}),
          job: data?.meta ?? data,
          reserved_worst_case_usd: estimate(book, op, items.length),
          reservation_note:
            'The worst case above is reserved now. Records that are not found are refunded; email misses are never charged.',
          next_step: `Poll get_bulk_job with job_type:"${args.job_type}" and the job_id from job; it waits while the job runs (a minute or two for 50). Do not look the same records up with another tool meanwhile: that charges them twice.`,
        });
      } catch (err: unknown) {
        return apiError(err);
      }
    },
  );

  // 15. get_bulk_job
  loggedTool(
    registrar,
    'get_bulk_job',
    `Status and results of a bulk job. ${priceTag('count_database')} Polling is free (the work was billed at submit time). While the job runs, this call waits for it up to wait_seconds before answering. processed stays 0 until the job ends, and a job of 50 takes a minute or two (realtime enrichment longer). Looking the same records up with another tool while the job runs charges them twice.`,
    {
      job_type: z.enum(['email_find', 'enrich_leads', 'enrich_companies']).describe('Same job_type used at submit.'),
      job_id: z.string().describe('job_id returned by start_bulk_job.'),
      wait_seconds: z
        .number()
        .min(0)
        .max(BULK_WAIT_MAX_S)
        .describe(
          `How long to wait for a running job before answering. Default ${BULK_WAIT_DEFAULT_S}; 0 answers at once.`,
        )
        .optional(),
      timeout_ms: PAGING.timeout_ms,
    },
    async (args, extra) => {
      try {
        const Authorization = await resolveAuthHeader(extra);
        const headers = apiHeaders(Authorization);
        const route = BULK_ROUTES[args.job_type];
        if (!route) throw Object.assign(new Error(`Unknown job_type: ${args.job_type}`), { status: 400 });
        const status = () =>
          callApi(
            fetcher,
            `${apiBase}${route.status}${encodeURIComponent(args.job_id)}/`,
            { method: 'GET', headers },
            timeoutOf(args),
          );
        const waitS = Math.min(BULK_WAIT_MAX_S, Math.max(0, Number(args?.wait_seconds ?? BULK_WAIT_DEFAULT_S) || 0));
        const pollMs = Math.max(10, Number(process.env.MCP_BULK_POLL_MS || '3000'));
        const started = Date.now();
        const deadline = started + waitS * 1000;
        let data = await status();
        if (bulkRunning(data) && waitS > 0) {
          data = await withProgress(extra, 'get_bulk_job', async () => {
            let latest = data;
            while (bulkRunning(latest) && Date.now() < deadline) {
              await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
              latest = await status();
            }
            return latest;
          });
        }
        const running = bulkRunning(data);
        return result({
          job_type: args.job_type,
          job_id: args.job_id,
          job: data?.meta ?? null,
          results: data?.data ?? null,
          ...(running
            ? {
                still_running: true,
                waited_seconds: Math.round((Date.now() - started) / 1000),
                next_step: BULK_RUNNING_STEP,
              }
            : {}),
          cost: { operation: 'bulk_status', amount_charged_usd: 0, billed: 'polling is free' },
        });
      } catch (err: unknown) {
        return apiError(err);
      }
    },
  );

  // 16. webhooks: one tool per operation. The Claude directory rejects a tool
  // that mixes reads and writes, and a host can only ask before the writes if
  // they are separate tools with their own annotations (src/tool-meta.ts).
  const WEBHOOK_EVENTS = z.enum([
    'email.find.bulk.completed',
    'enrich.lead.bulk.completed',
    'enrich.company.bulk.completed',
  ]);
  type WebhookAction = 'list' | 'create' | 'update' | 'delete' | 'test';
  const webhookCall = async (action: WebhookAction, args: any, extra: any) => {
    try {
      const Authorization = await resolveAuthHeader(extra);
      const headers = apiHeaders(Authorization);
      const base = `${apiBase}${V1}/webhooks/`;
      if (action !== 'list' && action !== 'create' && !args?.id) {
        throw Object.assign(new Error(`${action}_webhook requires id.`), { status: 400 });
      }
      let data: any;
      switch (action) {
        case 'list':
          data = await callApi(fetcher, base, { method: 'GET', headers }, timeoutOf(args));
          break;
        case 'create':
          if (!args?.url || !args?.events?.length) {
            throw Object.assign(new Error('create_webhook requires url and events.'), { status: 400 });
          }
          data = await callApi(
            fetcher,
            base,
            {
              method: 'POST',
              headers,
              body: JSON.stringify({
                url: args.url,
                events: args.events,
                ...(args.secret ? { secret: args.secret } : {}),
              }),
            },
            timeoutOf(args),
          );
          break;
        case 'update': {
          // The API refuses an empty event list (allow_empty=False); stop it here.
          if (Array.isArray(args.events) && args.events.length === 0) {
            throw Object.assign(
              new Error(
                'update_webhook: events cannot be empty. delete_webhook removes a webhook that should get none.',
              ),
              { status: 400 },
            );
          }
          const patch = {
            ...(args.url ? { url: args.url } : {}),
            ...(args.events ? { events: args.events } : {}),
            ...(args.secret ? { secret: args.secret } : {}),
          };
          if (Object.keys(patch).length === 0) {
            throw Object.assign(new Error('update_webhook needs at least one of url, events, secret.'), {
              status: 400,
            });
          }
          data = await callApi(
            fetcher,
            `${base}${encodeURIComponent(args.id)}/`,
            { method: 'PATCH', headers, body: JSON.stringify(patch) },
            timeoutOf(args),
          );
          break;
        }
        case 'delete':
          data = await callApi(
            fetcher,
            `${base}${encodeURIComponent(args.id)}/`,
            { method: 'DELETE', headers },
            timeoutOf(args),
          );
          break;
        case 'test':
          data = await callApi(
            fetcher,
            `${base}${encodeURIComponent(args.id)}/test/`,
            { method: 'POST', headers, body: '{}' },
            timeoutOf(args),
          );
          break;
      }
      return result({
        action,
        webhooks: data?.data ?? data ?? null,
        cost: { operation: 'webhooks', amount_charged_usd: 0, billed: 'free endpoint' },
      });
    } catch (err: unknown) {
      return apiError(err);
    }
  };
  const WEBHOOK_FREE = priceTag('count_database');

  loggedTool(
    registrar,
    'list_webhooks',
    `List the webhook endpoints registered for bulk-job completion events. ${WEBHOOK_FREE}`,
    { timeout_ms: PAGING.timeout_ms },
    (args, extra) => webhookCall('list', args, extra),
  );

  loggedTool(
    registrar,
    'create_webhook',
    `Register a URL that receives bulk-job completion events, so scheduled or unattended workflows are notified instead of polling. Each event carries the job's results (the emails or records it found) in its body. ${WEBHOOK_FREE}`,
    {
      url: z
        .string()
        .describe(
          'URL that receives the events, http or https. The API refuses a host that resolves to a private or internal address.',
        ),
      events: z.array(WEBHOOK_EVENTS).min(1).describe('Events to subscribe to.'),
      secret: z.string().describe('Shared secret for HMAC signature verification.').optional(),
      timeout_ms: PAGING.timeout_ms,
    },
    (args, extra) => webhookCall('create', args, extra),
  );

  loggedTool(
    registrar,
    'update_webhook',
    `Change the URL, events or signing secret of a registered webhook. ${WEBHOOK_FREE} A new URL changes where completion events, and the results they carry, are delivered; a new event list changes which events are sent.`,
    {
      id: z.string().describe('Webhook id, from list_webhooks.'),
      url: z
        .string()
        .describe(
          'New URL for the events, http or https. The API refuses a host that resolves to a private or internal address.',
        )
        .optional(),
      events: z.array(WEBHOOK_EVENTS).min(1).describe('New list of events, at least one.').optional(),
      secret: z.string().describe('New shared secret for HMAC signature verification.').optional(),
      timeout_ms: PAGING.timeout_ms,
    },
    (args, extra) => webhookCall('update', args, extra),
  );

  loggedTool(
    registrar,
    'delete_webhook',
    `Delete a registered webhook; its endpoint stops receiving completion events. ${WEBHOOK_FREE}`,
    {
      id: z.string().describe('Webhook id, from list_webhooks.'),
      timeout_ms: PAGING.timeout_ms,
    },
    (args, extra) => webhookCall('delete', args, extra),
  );

  loggedTool(
    registrar,
    'test_webhook',
    `Send a test event to a registered webhook endpoint. ${WEBHOOK_FREE}`,
    {
      id: z.string().describe('Webhook id, from list_webhooks.'),
      timeout_ms: PAGING.timeout_ms,
    },
    (args, extra) => webhookCall('test', args, extra),
  );

  // 17. health
  loggedTool(
    registrar,
    'health',
    `Liveness check. ${priceTag('count_database')} Confirms the MCP server is up, reports its version and (unless disabled) verifies the credential against a free account endpoint. It never touches a paid data endpoint, so it is safe for monitors.`,
    {
      check_credential: z
        .boolean()
        .describe('Also verify the API token against the free /accounts/me endpoint. Default true.')
        .optional(),
      timeout_ms: PAGING.timeout_ms,
    },
    async (args, extra) => {
      const started = Date.now();
      const out: Record<string, unknown> = {
        ok: true,
        server: 'up',
        version: VERSION,
        api_base: apiBase,
        cost: { operation: 'health', amount_charged_usd: 0, billed: 'free: no data endpoint is touched' },
      };
      let Authorization: string | null = null;
      try {
        Authorization = await resolveAuthHeader(extra);
        out.has_credential = true;
      } catch {
        out.has_credential = false;
      }
      if (args?.check_credential !== false && Authorization) {
        try {
          const data = await callApi(
            fetcher,
            `${apiBase}${V1}/accounts/me/`,
            { method: 'GET', headers: apiHeaders(Authorization) },
            timeoutOf(args),
          );
          out.credential_valid = true;
          out.account = data?.data?.email ?? null;
          out.balance_usd = accountMoney(data?.data, await noPeopleData(Authorization)).balance_usd;
        } catch (err: any) {
          out.ok = false;
          out.credential_valid = false;
          out.credential_error = { status: err?.status ?? null, detail: err?.detail ?? String(err) };
        }
      }
      out.ms = Date.now() - started;
      return result(out);
    },
  );

  // Nothing is visible to a client until this runs — see createRegistrar.
  registrar.flush();
  // The rest is about the account behind the key, and here there is none.
  if (guest) return;

  // Vocabularies, live prices and account state as readable resources, plus the
  // workflow prompts. Both degrade to a no-op against a server double that does
  // not implement them, so the tool tests stay unaffected.
  registerResources(server, {
    fetcher,
    apiBase,
    resolveAuthHeader,
    apiHeaders,
    priceBook: (authorization, headers) => priceBook(authorization, headers),
    noPeopleData,
  });
  registerPrompts(server);

  // What each account lists (PRO-2526): one free users/me per credential, cached.
  // A credential that cannot be read, or an API that does not answer, keeps the
  // full list; the API refuses people calls on its own (403 leads_off).
  const askFor = (ask: (authorization: string) => Promise<boolean | null>) => async (ctx: unknown) => {
    try {
      return await ask(await resolveAuthHeader(ctx));
    } catch {
      return null;
    }
  };
  installAccountView(server, askFor(access.leadsOff), askFor(descriptionSearch.isOpen));
}

/**
 * "You found N matches — here is what the next step costs." Quoted at the
 * account's own rates, for the row counts an agent actually picks.
 */
/**
 * Prices for the step after a count. `people: false` (an account without people data,
 * count_companies only) leaves out the preview price: that tool is not listed
 * for it. `aiSearch` (its company search is ai_company_search): no prices of rows, the
 * tool that sells them is not listed either.
 */
function estimateBlock(
  book: PriceBook,
  mode: 'database' | 'realtime',
  count: unknown,
  { people = true, aiSearch = false }: { people?: boolean; aiSearch?: boolean } = {},
) {
  const searchOp: Operation = mode === 'database' ? 'search_database' : 'search_realtime';
  const rows = [10, 25, 100];
  const total = typeof count === 'number' ? count : null;
  const priced_at = !book.account_specific
    ? 'published list prices'
    : book.tiered && people
      ? `your account tier ${book.tier ?? '?'}`
      : 'your account prices';
  if (aiSearch) {
    return {
      priced_at,
      ai_company_search: AI_SEARCH_NEXT_STEP,
      email_usd_per_valid_email: round(book.prices.email_find),
    };
  }
  return {
    priced_at,
    ...(mode === 'database'
      ? { thin_search: 'free: search with detail "thin" (the default) costs $0 up to a daily row quota' }
      : {}),
    search_usd_per_row: round(book.prices[searchOp]),
    search_cost_for: Object.fromEntries(rows.map(n => [`${n}_rows`, estimate(book, searchOp, n)])),
    ...(people ? { preview_usd_per_row: round(book.prices.preview) } : {}),
    email_usd_per_valid_email: round(book.prices.email_find),
    ...(total != null && total > 0
      ? { all_matches_would_cost_usd: estimate(book, searchOp, total), all_matches_rows: total }
      : {}),
  };
}
