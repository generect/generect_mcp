/**
 * Enterprise Managed Auth: Claude "auto-connect" through the JWT bearer grant.
 *
 * A Claude Team or Enterprise organization can connect its members to this
 * server without each of them signing in. Claude signs a short-lived identity
 * assertion (an ID-JAG, draft-ietf-oauth-identity-assertion-authz-grant) for
 * the member and presents it at our token endpoint with
 * `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`; we validate it and
 * answer with the same kind of access token the interactive flow issues.
 *
 * Contract: https://claude.com/docs/connectors/building/enterprise-managed-auth
 * (compared again 2026-12-23). The ten checks below are that page's "Validate
 * the identity assertion", in its order, with its error codes: a failed resource
 * check is `invalid_target`, every other failed check `invalid_grant`, and a
 * valid assertion for a person who may not sign in is `access_denied` ("Find the
 * user"; ID-JAG draft §4.4.3: a new assertion will not help).
 *
 * What this module does NOT decide is who the workspace and the user are.
 * Generect's workspace is a Team in the Generect API (api_parser `teams`), and
 * the trusted issuers live there, set by the team's owner or admins. This side
 * asks the API twice: which team registered the issuer (before any key is
 * fetched, as the contract requires), and, after every check here passed, for
 * the member's API key. The API verifies the assertion again on the second
 * call, so the service key alone cannot get anybody's API key.
 *
 * Only Claude-issued assertions are accepted. Identity-provider-issued ones
 * (Okta) need the user found by `iss` + `sub` as the product's own SSO knows
 * them, and Generect has no SSO to know them from.
 *
 * Off unless MCP_EMA_ENABLED=true. Off, the token endpoint and the metadata
 * are exactly what they were.
 */
import { Request, Response } from 'express';
import {
  createLocalJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  errors as joseErrors,
  jwtVerify,
  JSONWebKeySet,
} from 'jose';
import { generateAccessToken, getIssuer, getMcpEndpointUrl } from './jwt.js';
import { safeFetchJsonWithHeaders } from './ssrf.js';
import { rateLimitAllow } from './ratelimit.js';
import { toApiKey } from './credential.js';
import { requireSecret } from './secrets.js';

export const JWT_BEARER_GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
/** `authorization_grant_profiles_supported` value of the MCP extension (ID-JAG draft §7.2). */
export const ID_JAG_GRANT_PROFILE = 'urn:ietf:params:oauth:grant-profile:id-jag';
export const ID_JAG_TYP = 'oauth-id-jag+jwt';
export const CLAUDE_ISSUER_HOST = 'identity.anthropic.com';
/** Claude's public Client ID Metadata Document, the client_id Claude presents to us. */
export const CLAUDE_PUBLIC_CLIENT_ID = 'https://claude.ai/oauth/mcp-oauth-client-metadata';

// A setting that is not a positive number keeps its default: NaN would
// silently switch a limit off.
function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

const CLOCK_SKEW_SECONDS = 60;
// The longest life (`exp - iat`) an assertion may claim. Claude's live 45
// seconds; one that claims longer is not the short-lived proof this grant
// relies on, and would hold its place in the replay store for as long. The
// Generect API has the same bound (api_parser `teams/auto_connect.py`).
export const MAX_ASSERTION_LIFETIME_SECONDS = 300;
const ALLOWED_ALGS = ['ES256', 'RS256'];
const GENERECT_API_BASE = () => process.env.GENERECT_API_BASE || 'https://api.generect.com';
const BACKEND_TIMEOUT_MS = positiveInt(process.env.MCP_UPSTREAM_TIMEOUT_MS, 15_000);
// Requests per IP per minute. Claude's servers present every member of an
// organization from a few addresses, an assertion per member per hour, so this
// is a ceiling against abuse, not a pace a real organization reaches.
const RATE_MAX = positiveInt(process.env.MCP_EMA_RATE_MAX, 600);
const RATE_WINDOW_MS = 60 * 1000;

export function emaEnabled(): boolean {
  return process.env.MCP_EMA_ENABLED === 'true';
}

/**
 * Startup check, like the other secrets (secrets.ts): with auto-connect on in
 * production, a missing service key would turn every Claude sign-in into a 500
 * instead of refusing to start.
 */
export function assertEmaConfigured(): void {
  if (!emaEnabled()) return;
  requireSecret('MCP_EMA_SERVICE_KEY');
}

/** Lifetime of a token from this grant. One hour by default, never more than a day. */
export function emaAccessTokenTtlSeconds(): number {
  const n = Number(process.env.MCP_EMA_ACCESS_TOKEN_TTL_SECONDS || '3600');
  if (!Number.isFinite(n) || n <= 0) return 3600;
  return Math.min(Math.floor(n), 24 * 60 * 60);
}

/** Clients allowed to use this grant: Claude's public client unless configured. */
export function emaClientIds(): string[] {
  return (process.env.MCP_EMA_CLIENT_IDS || CLAUDE_PUBLIC_CLIENT_ID)
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}

/**
 * A Claude issuer URL: `https://identity.anthropic.com/issuers/<issuer-id>`,
 * exactly, in its canonical form. "Exact host" is the contract's word: a
 * look-alike host, a port, a query, a different path or a non-canonical
 * spelling is not a Claude issuer.
 */
export function isClaudeIssuer(iss: unknown): iss is string {
  if (typeof iss !== 'string' || iss.length > 512) return false;
  let u: URL;
  try {
    u = new URL(iss);
  } catch {
    return false;
  }
  return (
    u.protocol === 'https:' &&
    u.hostname === CLAUDE_ISSUER_HOST &&
    u.port === '' &&
    !u.username &&
    !u.password &&
    !u.search &&
    !u.hash &&
    /^\/issuers\/[A-Za-z0-9._~-]+$/.test(u.pathname) &&
    u.href === iss
  );
}

/** An OAuth error for the token endpoint: `{error, error_description}` with a status. */
export class EmaGrantError extends Error {
  constructor(
    readonly error: string,
    readonly description: string,
    readonly status = 400,
  ) {
    super(`${error}: ${description}`);
  }
}

const invalidGrant = (d: string) => new EmaGrantError('invalid_grant', d);

/** The Generect API's refusals of the person, not of the assertion (its `Refusal` codes). */
const PERSON_REFUSED = new Set(['not_a_member', 'account_inactive', 'email_unverified']);

// ---------------------------------------------------------------------------
// Check 10's comparison. RFC 8707 resource values, compared as the contract
// says: the whole value, ignoring a trailing slash, host letter case and a
// default port. WHATWG URL parsing already lowercases the host and drops a
// default port; the rest is the path's trailing slash.
export function normalizeResource(value: string): string | null {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.hash || u.username || u.password) return null;
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}${u.search}`;
}

/** The resources this authorization server issues tokens for: this deployment's /mcp. */
export function publishedResources(): string[] {
  return [normalizeResource(getMcpEndpointUrl())!];
}

// ---------------------------------------------------------------------------
// Check 9: replay. Each `jti` from an issuer is accepted once and remembered
// until `exp` plus the clock skew. In memory: the server runs as one process
// (ecosystem.config.cjs explains why), and an assertion lives 45 seconds, so a
// restart forgets only what was about to expire anyway. A full store refuses
// rather than forgets: the contract says to reject what we can't check.
export class JtiStore {
  private seen = new Map<string, number>();
  constructor(
    private readonly max = positiveInt(process.env.MCP_EMA_JTI_MAX, 100_000),
    private readonly now = () => Date.now(),
  ) {}

  /** True if this is the first time; false if seen. Throws when it cannot remember. */
  claim(iss: string, jti: string, expSeconds: number): boolean {
    const key = `${iss}\n${jti}`;
    const nowMs = this.now();
    const until = (expSeconds + CLOCK_SKEW_SECONDS) * 1000;
    const prior = this.seen.get(key);
    if (prior !== undefined && prior > nowMs) return false;
    if (this.seen.size >= this.max) this.sweep(nowMs);
    if (this.seen.size >= this.max) {
      throw new EmaGrantError('temporarily_unavailable', 'Cannot check this assertion for replay right now.', 503);
    }
    this.seen.set(key, until);
    return true;
  }

  sweep(nowMs = this.now()): void {
    for (const [k, until] of this.seen) if (until <= nowMs) this.seen.delete(k);
  }

  get size(): number {
    return this.seen.size;
  }
}

// ---------------------------------------------------------------------------
// Check 2: the issuer's keys. `<iss>/.well-known/openid-configuration`, whose
// `issuer` must equal `iss`, names `jwks_uri`. A Claude issuer's document is
// not a full OpenID configuration, so only those two fields are read. Keys in
// the assertion's own header (jwk, jku, x5u) are never used: verification runs
// against a local key set built from what we fetched. Cached as the key set's
// Cache-Control allows; an unknown `kid` refetches, at most once per
// REFETCH_MIN_MS per issuer so a stream of made-up kids is not a fetch loop.

export type JsonFetcher = (url: string) => Promise<{ body: any; headers: Headers }>;

const DEFAULT_KEYS_TTL_MS = 5 * 60 * 1000;
const MAX_KEYS_TTL_MS = 24 * 60 * 60 * 1000;
const REFETCH_MIN_MS = 30 * 1000;

function cacheLifetimeMs(headers: Headers): number {
  const cc = (headers.get('cache-control') || '').toLowerCase();
  if (/(^|[\s,])(no-store|no-cache)([\s,=]|$)/.test(cc)) return 0;
  const m = /(?:^|[\s,])max-age\s*=\s*"?(\d+)"?/.exec(cc);
  if (!m) return DEFAULT_KEYS_TTL_MS;
  return Math.min(Number(m[1]) * 1000, MAX_KEYS_TTL_MS);
}

interface CachedKeys {
  jwks: JSONWebKeySet;
  fetchedAt: number;
  expiresAt: number;
}

export class IssuerKeys {
  private cache = new Map<string, CachedKeys>();
  constructor(
    private readonly fetchJson: JsonFetcher = url => safeFetchJsonWithHeaders(url, { timeoutMs: 5000 }),
    private readonly now = () => Date.now(),
  ) {}

  async get(iss: string): Promise<JSONWebKeySet> {
    const hit = this.cache.get(iss);
    if (hit && hit.expiresAt > this.now()) return hit.jwks;
    return this.load(iss);
  }

  /** Fetch again after an unknown kid, unless we just did. Null when throttled. */
  async refresh(iss: string): Promise<JSONWebKeySet | null> {
    const hit = this.cache.get(iss);
    if (hit && this.now() - hit.fetchedAt < REFETCH_MIN_MS) return null;
    return this.load(iss);
  }

  private async load(iss: string): Promise<JSONWebKeySet> {
    let config: any;
    try {
      config = (await this.fetchJson(`${iss}/.well-known/openid-configuration`)).body;
    } catch (e) {
      // Unreachable is not a verdict on the assertion: Claude may try again.
      throw new EmaGrantError(
        'temporarily_unavailable',
        `Could not read the issuer's configuration: ${e instanceof Error ? e.message : String(e)}`,
        503,
      );
    }
    if (!config || typeof config !== 'object' || config.issuer !== iss) {
      throw invalidGrant("The issuer's configuration names a different issuer.");
    }
    if (typeof config.jwks_uri !== 'string') throw invalidGrant("The issuer's configuration has no jwks_uri.");
    let fetched: { body: any; headers: Headers };
    try {
      fetched = await this.fetchJson(config.jwks_uri);
    } catch (e) {
      // Unreachable is not a verdict on the assertion: Claude may try again.
      throw new EmaGrantError(
        'temporarily_unavailable',
        `Could not read the issuer's keys: ${e instanceof Error ? e.message : String(e)}`,
        503,
      );
    }
    const jwks = fetched.body;
    if (!jwks || !Array.isArray(jwks.keys)) throw invalidGrant("The issuer's key set has no keys.");
    const at = this.now();
    this.cache.set(iss, { jwks, fetchedAt: at, expiresAt: at + cacheLifetimeMs(fetched.headers) });
    return jwks;
  }
}

// ---------------------------------------------------------------------------
// Who the workspace and the member are: the Generect API (see the header).

export interface EmaWorkspace {
  workspaceId: string;
  trustedIssuers: string[];
}

export interface EmaMember {
  apiToken: string;
  userId: string;
  workspaceId: string;
}

export interface EmaDirectory {
  /** The one workspace this assertion is for, by `aud_tenant` or by the issuer that registered it. */
  resolveWorkspace(q: { iss: string; audTenant?: string }): Promise<EmaWorkspace>;
  /** The member's API key. Called only after every check here passed. */
  memberToken(q: { assertion: string; clientId: string }): Promise<EmaMember>;
}

type Fetch = typeof fetch;

/**
 * The Generect API side, `/api/teams/ema/...` in api_parser. Authenticated with
 * MCP_EMA_SERVICE_KEY in `X-Generect-Ema-Key`. A refusal comes back as
 * `{error, error_description}` and is passed on with that text, which Claude
 * shows the administrator in its connection test: as `access_denied` when it is
 * the person who may not sign in, as `invalid_grant` otherwise.
 */
export class GenerectEmaDirectory implements EmaDirectory {
  constructor(
    private readonly fetcher: Fetch = fetch,
    private readonly base: () => string = GENERECT_API_BASE,
    private readonly key: () => string = () => process.env.MCP_EMA_SERVICE_KEY || '',
    private readonly timeoutMs: number = BACKEND_TIMEOUT_MS,
  ) {}

  private async post(path: string, body: unknown): Promise<any> {
    const key = this.key();
    if (!key) throw new EmaGrantError('server_error', 'Auto-connect is not configured on this server.', 500);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res: globalThis.Response;
    let data: any;
    // The timer covers the body as well: a reply that sends its headers and
    // then stalls must not hold the token request open.
    try {
      res = await this.fetcher(`${this.base()}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Generect-Ema-Key': key },
        body: JSON.stringify(body),
        signal: controller.signal,
        redirect: 'manual',
      });
      data = await res.json().catch(() => null);
    } catch {
      throw new EmaGrantError('temporarily_unavailable', 'Generect could not be reached. Try again.', 503);
    } finally {
      clearTimeout(timer);
    }
    if (controller.signal.aborted) {
      throw new EmaGrantError('temporarily_unavailable', 'Generect did not answer in time. Try again.', 503);
    }
    if (res.ok && data && typeof data === 'object') return data;
    // A person the API refuses comes back as a 400, 404 or 409 with
    // `{error, error_description}`. Any other 4xx (our service key refused, the
    // endpoint answering 404 because its key is unset there) is a configuration
    // fault on our side, never the user's.
    if (
      res.status >= 400 &&
      res.status < 500 &&
      res.status !== 401 &&
      res.status !== 403 &&
      typeof data?.error === 'string'
    ) {
      const desc = typeof data.error_description === 'string' ? data.error_description : data.error;
      throw new EmaGrantError(PERSON_REFUSED.has(data.error) ? 'access_denied' : 'invalid_grant', desc.slice(0, 300));
    }
    if (res.status >= 400 && res.status < 500) {
      console.error(
        JSON.stringify({
          ts: new Date().toISOString(),
          event: 'ema_backend_refused_service',
          path,
          status: res.status,
        }),
      );
      throw new EmaGrantError('server_error', 'Auto-connect is misconfigured on this server.', 500);
    }
    throw new EmaGrantError('temporarily_unavailable', 'Generect could not answer right now. Try again.', 503);
  }

  async resolveWorkspace(q: { iss: string; audTenant?: string }): Promise<EmaWorkspace> {
    const data = await this.post('/api/teams/ema/resolve/', { iss: q.iss, aud_tenant: q.audTenant ?? null });
    if (typeof data.team_id !== 'string' || !Array.isArray(data.trusted_issuers)) {
      throw new EmaGrantError('temporarily_unavailable', 'Generect answered in an unexpected shape.', 503);
    }
    return {
      workspaceId: data.team_id,
      trustedIssuers: data.trusted_issuers.filter((s: unknown) => typeof s === 'string'),
    };
  }

  async memberToken(q: { assertion: string; clientId: string }): Promise<EmaMember> {
    const data = await this.post('/api/teams/ema/exchange/', { assertion: q.assertion, client_id: q.clientId });
    if (
      typeof data.token !== 'string' ||
      !data.token ||
      typeof data.user_id !== 'string' ||
      typeof data.team_id !== 'string'
    ) {
      throw new EmaGrantError('temporarily_unavailable', 'Generect answered in an unexpected shape.', 503);
    }
    return { apiToken: data.token, userId: data.user_id, workspaceId: data.team_id };
  }
}

// ---------------------------------------------------------------------------
// The grant.

export interface EmaDeps {
  directory: EmaDirectory;
  keys: IssuerKeys;
  jtis: JtiStore;
  now?: () => number;
}

let deps: EmaDeps | null = null;

function defaultDeps(): EmaDeps {
  if (!deps) deps = { directory: new GenerectEmaDirectory(), keys: new IssuerKeys(), jtis: new JtiStore() };
  return deps;
}

/** Tests swap the Generect API, the key fetcher and the clock. */
export function setEmaDeps(next: EmaDeps | null): void {
  deps = next;
}

export interface EmaGrantResult {
  accessToken: string;
  expiresIn: number;
  scope: string;
  workspaceId: string;
}

function single(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new EmaGrantError('invalid_request', `${name} must be given once.`);
  return value;
}

/**
 * Validate one token request carrying an identity assertion and mint the access
 * token. Pure of Express so the checks can be driven one by one in tests.
 */
export async function exchangeAssertion(
  params: { assertion: unknown; clientId: string | undefined; resource: unknown },
  d: EmaDeps = defaultDeps(),
): Promise<EmaGrantResult> {
  const now = Math.floor((d.now ?? Date.now)() / 1000);
  const assertion = single(params.assertion, 'assertion');
  if (!assertion) throw new EmaGrantError('invalid_request', 'assertion is required.');
  if (assertion.length > 16 * 1024) throw invalidGrant('The assertion is too large.');
  const clientId = params.clientId;
  if (!clientId) throw new EmaGrantError('invalid_request', 'client_id is required.');
  if (!emaClientIds().includes(clientId)) {
    throw new EmaGrantError('unauthorized_client', 'This client may not use the JWT bearer grant here.');
  }
  const resource = single(params.resource, 'resource');

  // Unverified reads, used only to know which issuer and workspace to check
  // against. Nothing from here is trusted until the signature is verified.
  let unverified: Record<string, unknown>;
  try {
    decodeProtectedHeader(assertion);
    unverified = decodeJwt(assertion);
  } catch {
    throw invalidGrant('The assertion is not a well-formed JWT.');
  }
  const iss = unverified.iss;
  if (typeof iss !== 'string' || !iss) throw invalidGrant('The assertion has no issuer.');
  if (!isClaudeIssuer(iss)) {
    throw invalidGrant('Only Claude-issued assertions are accepted (https://identity.anthropic.com/issuers/...).');
  }
  const audTenant =
    typeof unverified.aud_tenant === 'string' && unverified.aud_tenant ? unverified.aud_tenant : undefined;

  // The workspace, then check 1 (issuer), BEFORE any key is fetched.
  const workspace = await d.directory.resolveWorkspace({ iss, audTenant });
  if (!workspace.trustedIssuers.includes(iss)) {
    throw invalidGrant('This issuer is not a trusted issuer of the Generect team.');
  }

  // 2 keys, 3 signature.
  let payload: Record<string, any>;
  let header: Record<string, any>;
  const verify = (jwks: JSONWebKeySet) =>
    jwtVerify(assertion, createLocalJWKSet(jwks), {
      algorithms: ALLOWED_ALGS,
      clockTolerance: CLOCK_SKEW_SECONDS,
      currentDate: new Date(now * 1000),
    });
  try {
    let result;
    try {
      result = await verify(await d.keys.get(iss));
    } catch (e) {
      if (!(e instanceof joseErrors.JWKSNoMatchingKey)) throw e;
      const fresh = await d.keys.refresh(iss);
      if (!fresh) throw e;
      result = await verify(fresh);
    }
    payload = result.payload as Record<string, any>;
    header = result.protectedHeader as Record<string, any>;
  } catch (e) {
    if (e instanceof EmaGrantError) throw e;
    if (e instanceof joseErrors.JWTExpired) throw invalidGrant('The assertion has expired.');
    if (e instanceof joseErrors.JOSEAlgNotAllowed)
      throw invalidGrant('The assertion is signed with an algorithm other than ES256 or RS256.');
    if (e instanceof joseErrors.JWKSNoMatchingKey)
      throw invalidGrant("No key in the issuer's key set matches the assertion.");
    throw invalidGrant('The assertion signature or claims are invalid.');
  }

  // 4 type.
  const typ = typeof header.typ === 'string' ? header.typ.toLowerCase().replace(/^application\//, '') : '';
  if (typ !== ID_JAG_TYP) throw invalidGrant(`The assertion's typ is not ${ID_JAG_TYP}.`);

  // 5 audience: our issuer exactly, a string or a one-element array.
  const aud = payload.aud;
  const ourIssuer = getIssuer();
  const audOk =
    typeof aud === 'string' ? aud === ourIssuer : Array.isArray(aud) && aud.length === 1 && aud[0] === ourIssuer;
  if (!audOk) throw invalidGrant(`The assertion's audience is not ${ourIssuer}.`);

  // 6 client.
  if (payload.client_id !== clientId) throw invalidGrant("The assertion's client_id is not this request's client_id.");

  // 7 subject.
  if (typeof payload.sub !== 'string' || !payload.sub) throw invalidGrant('The assertion has no subject.');

  // 8 time. jose enforced exp with the skew; exp and iat must also be present,
  // iat may not be in the future, and the two may not be far apart (ours, not
  // the guide's: it leaves the lifetime to the issuer).
  if (typeof payload.exp !== 'number') throw invalidGrant('The assertion has no exp.');
  if (payload.exp + CLOCK_SKEW_SECONDS <= now) throw invalidGrant('The assertion has expired.');
  if (typeof payload.iat !== 'number') throw invalidGrant('The assertion has no iat.');
  if (payload.iat > now + CLOCK_SKEW_SECONDS) throw invalidGrant('The assertion was issued in the future.');
  if (payload.exp - payload.iat > MAX_ASSERTION_LIFETIME_SECONDS) {
    throw invalidGrant(`The assertion is valid for longer than ${MAX_ASSERTION_LIFETIME_SECONDS} seconds.`);
  }

  // 9 replay.
  if (typeof payload.jti !== 'string' || !payload.jti) throw invalidGrant('The assertion has no jti.');
  if (!d.jtis.claim(iss, payload.jti, payload.exp)) throw invalidGrant('The assertion was already used.');

  // 10 resource: the request parameter, and the ID-JAG's own `resource` claim
  // when it carries one (the MCP extension's profile), must name this server.
  // The claim may be a string or a list (RFC 8707 allows several); every value
  // must be ours, and anything else in it is refused rather than skipped.
  const published = publishedResources();
  const claimed = payload.resource;
  if (claimed !== undefined && typeof claimed !== 'string' && !Array.isArray(claimed)) {
    throw new EmaGrantError('invalid_target', "The assertion's resource claim is not a URL.");
  }
  const claimedList: unknown[] = claimed === undefined ? [] : Array.isArray(claimed) ? claimed : [claimed];
  for (const r of [...(resource === undefined ? [] : [resource]), ...claimedList]) {
    const n = typeof r === 'string' ? normalizeResource(r) : null;
    if (!n || !published.includes(n)) {
      throw new EmaGrantError('invalid_target', `${String(r).slice(0, 200)} is not a resource of this server.`);
    }
  }

  // Find the member. Claude-issued: by email, in the workspace the issuer
  // resolved to, only with a verified address. The Generect API does that and
  // verifies the assertion again; see the header.
  const member = await d.directory.memberToken({ assertion, clientId });
  if (member.workspaceId !== workspace.workspaceId) {
    throw invalidGrant('The Generect team changed during sign-in. Try again.');
  }

  const ttl = emaAccessTokenTtlSeconds();
  const accessToken = await generateAccessToken(toApiKey(member.apiToken), `ema:${member.userId}`, clientId, ttl);
  return { accessToken, expiresIn: ttl, scope: 'generect:api', workspaceId: workspace.workspaceId };
}

// Refusals name the member's address so the administrator sees who failed in
// Claude's connection test. The log line keeps the reason without it: payload
// (PII) logging is off unless MCP_LOG_PAYLOADS=1 (README "Logging").
export function redactEmails(text: string): string {
  return process.env.MCP_LOG_PAYLOADS === '1' ? text : text.replace(/[^\s@<>"']+@[^\s@<>"']+/g, '<email>');
}

function logGrant(fields: Record<string, unknown>): void {
  console.error(JSON.stringify({ ts: new Date().toISOString(), event: 'ema_grant', ...fields }));
}

/** POST /oauth/token with grant_type=jwt-bearer. Cache headers are set by the caller. */
export async function handleJwtBearerGrant(req: Request, res: Response, clientId: string | undefined): Promise<void> {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  if (!rateLimitAllow(`ema:${ip}`, RATE_MAX, RATE_WINDOW_MS)) {
    res
      .status(429)
      .json({ error: 'temporarily_unavailable', error_description: 'Too many requests. Try again later.' });
    return;
  }
  let iss: unknown;
  try {
    iss = decodeJwt(String(req.body?.assertion ?? '')).iss;
  } catch {
    iss = undefined;
  }
  try {
    const r = await exchangeAssertion({ assertion: req.body?.assertion, clientId, resource: req.body?.resource });
    logGrant({ outcome: 'issued', iss, client_id: clientId, team_id: r.workspaceId });
    res.json({ access_token: r.accessToken, token_type: 'Bearer', expires_in: r.expiresIn, scope: r.scope });
  } catch (e) {
    const err =
      e instanceof EmaGrantError
        ? e
        : new EmaGrantError('server_error', 'Something went wrong. Please try again.', 500);
    logGrant({
      outcome: 'refused',
      iss: typeof iss === 'string' ? iss.slice(0, 200) : null,
      client_id: clientId ?? null,
      error: err.error,
      reason: redactEmails(err.description),
      ...(e instanceof EmaGrantError ? {} : { exception: String(e) }),
    });
    res.status(err.status).json({ error: err.error, error_description: err.description });
  }
}
