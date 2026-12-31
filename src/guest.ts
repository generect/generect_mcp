import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import ipaddr from 'ipaddr.js';
import { toApiKey, toAuthHeader } from './auth/credential.js';
import { DESCRIPTION_SEARCH_PATH } from './access.js';
import { VERSION } from './version.js';

// ---------------------------------------------------------------------------
// A company search before there is an account (PVP-91)
// ---------------------------------------------------------------------------
// At /companies an agent searches at once: no key, no sign-in, no card. The API is
// called with the key of one account of ours (MCP_GUEST_API_KEY) and told who asks:
// the guest (one conversation) and the person behind it, as an HMAC. The API counts
// the person's searches of the day and refuses the next one. What all the guests may
// cost together is the daily limit of that account.
//
// Every answer carries a link. The person opens it, signs in or signs up in the app
// and approves; the searches of the conversation move to their account and the same
// conversation goes on with the key and the limits of that account.
//
// What a guest is bound to is the conversation, never an address or a user id of a
// host: those are not secrets, and somebody else could come with them.

type Fetcher = typeof fetch;

/** Where a client connects without an account. */
export const GUEST_PATH = '/companies';
/** The one tool there, signed in or not: an approval obtained by a trick opens nothing else. */
export const GUEST_TOOL = 'ai_company_search';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_GUESTS = 20_000;

/** Claude calls every server from here (https://platform.claude.com/docs/en/api/ip-addresses). */
const ANTHROPIC_NETWORKS = ['160.79.104.0/21'];
/** ChatGPT calls from these, a few hundred ranges that change. */
export const OPENAI_NETWORKS_URL = 'https://openai.com/chatgpt-connectors.json';

export interface Guest {
  /** Also the secret of the conversation: whoever has it searches as this guest. */
  id: string;
  /** In the sign-in link. Not the id: the link is shown to people and says nothing about the search. */
  code: string;
  clientName: string;
  /** The account's key once the person has approved. */
  apiKey?: string;
  /** How many searches moved to the account; undefined when the API did not say. */
  moved?: number;
  since: number;
}

export interface GuestDeskOptions {
  /** The key of the guest account. */
  key: string;
  apiBase: string;
  /** The public address of this server. */
  baseUrl: string;
  fetcher?: Fetcher;
  now?: () => number;
}

/** What `ai_company_search` needs to search for a guest. */
export interface GuestVisit {
  authorization: string;
  /** Added to the address of the search. */
  path: string;
  /** Added to the headers of the search. */
  headers: Record<string, string>;
  /** `guest` of a good answer, from the API's `meta.guest`. */
  receipt(meta: any): Record<string, unknown>;
  /** The answer to a refused search, or null when it is not about being a guest. */
  refusal(err: any): Record<string, unknown> | null;
  /** The id to bring back with the next call; undefined when the client has a session for that. */
  session?: string;
}

export interface GuestCaller {
  /** The client keeps no session (2026-07-28), so the conversation is known by an argument of the tool. */
  sessionless: boolean;
  visit(session: unknown, subject: unknown): GuestVisit;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Names people know, for the clients that introduce themselves by a package name. */
const CLIENT_NAMES: ReadonlyArray<[RegExp, string]> = [
  [/^claude[- ]?code/i, 'Claude Code'],
  [/^(claude|anthropic)/i, 'Claude'],
  [/^codex/i, 'Codex'],
  [/^(openai|chatgpt)/i, 'ChatGPT'],
  [/^cursor/i, 'Cursor'],
  [/^antigravity/i, 'Antigravity'],
];

/** The client's name as the person will read it on the consent page. */
export function clientNameOf(name: unknown): string {
  const said = typeof name === 'string' ? name.replace(/[^\p{L}\p{N} ._-]/gu, '').trim() : '';
  const known = CLIENT_NAMES.find(([pattern]) => pattern.test(said));
  return known ? known[1] : said.slice(0, 40) || 'your agent';
}

export class GuestDesk {
  private readonly guests = new Map<string, Guest>();
  private readonly codes = new Map<string, string>();
  private shared = ANTHROPIC_NETWORKS.map(range => ipaddr.parseCIDR(range));
  private readonly fetcher: Fetcher;
  private readonly now: () => number;

  constructor(private readonly options: GuestDeskOptions) {
    this.fetcher = options.fetcher ?? fetch;
    this.now = options.now ?? Date.now;
  }

  /** One client: `ip` is where it calls from, `name` how it introduced itself. */
  caller(ip: string | undefined, name: unknown, sessionless: boolean): GuestCaller {
    let own: string | undefined;
    return {
      sessionless,
      visit: (session, subject) => {
        const guest = this.guest(sessionless ? session : own, clientNameOf(name));
        own = guest.id;
        return this.visit(guest, this.person(ip, subject, guest.id), sessionless);
      },
    };
  }

  /** The guest a sign-in link is for. */
  byCode(code: string): Guest | null {
    const guest = this.guests.get(this.codes.get(code) ?? '');
    return guest && guest.since > this.now() - DAY_MS ? guest : null;
  }

  /**
   * The person has approved with the key of their account. False when the account does not
   * have this search: the guest then stays a guest and keeps the free searches.
   */
  async signIn(guest: Guest, apiKey: string): Promise<boolean> {
    if (guest.apiKey) return true;
    let moved: number | undefined;
    try {
      const res = await this.fetcher(
        `${this.options.apiBase}${DESCRIPTION_SEARCH_PATH}guest/${encodeURIComponent(guest.id)}/claim/`,
        {
          method: 'POST',
          headers: { Authorization: toAuthHeader(apiKey), 'User-Agent': `generect-mcp/${VERSION}` },
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (res.status === 404) return false;
      const searches = res.ok ? ((await res.json()) as any)?.data?.searches : undefined;
      if (typeof searches === 'number') moved = searches;
    } catch (err) {
      // The account is theirs either way; only the earlier searches stay behind.
      console.error(JSON.stringify({ ts: new Date().toISOString(), event: 'guest_claim_failed', error: String(err) }));
    }
    guest.apiKey = toApiKey(apiKey);
    guest.moved = moved;
    guest.since = this.now();
    this.codes.delete(guest.code);
    return true;
  }

  /**
   * Who the searches of the day are counted for. An address is a person, except where one address
   * serves everybody: there it is the host's own id of its user, else the conversation.
   */
  person(ip: string | undefined, subject: unknown, guestId: string): string {
    let who = this.address(ip) ?? guestId;
    if (who === guestId && ip && ipaddr.isValid(ip) && typeof subject === 'string' && subject) {
      who = `subject:${subject}`;
    }
    return createHmac('sha256', this.options.key).update(who).digest('hex').slice(0, 32);
  }

  /** The address as one caller; null when it is not known, or serves everybody (Claude, ChatGPT). */
  address(ip: string | undefined): string | null {
    if (!ip || !ipaddr.isValid(ip)) return null;
    const address = ipaddr.process(ip);
    if (this.shared.some(([net, bits]) => net.kind() === address.kind() && address.match(net as any, bits)))
      return null;
    // An IPv6 network is one household, and it can take a new address for every call.
    return address.kind() === 'ipv6'
      ? (address as ipaddr.IPv6).parts.slice(0, 4).join(':')
      : address.toNormalizedString();
  }

  /** Learns where ChatGPT calls from. Until then its users share the few searches of one person. */
  async loadNetworks(): Promise<void> {
    try {
      const res = await this.fetcher(OPENAI_NETWORKS_URL, { signal: AbortSignal.timeout(10_000) });
      const list = (await res.json()) as { prefixes?: Array<Record<string, string>> };
      const ranges = (list.prefixes ?? []).map(entry => entry.ipv4Prefix ?? entry.ipv6Prefix).filter(Boolean);
      if (!res.ok || ranges.length === 0) throw new Error(`HTTP ${res.status}, ${ranges.length} ranges`);
      this.shared = [...ANTHROPIC_NETWORKS, ...ranges].map(range => ipaddr.parseCIDR(range));
    } catch (err) {
      console.error(
        JSON.stringify({ ts: new Date().toISOString(), event: 'guest_networks_failed', error: String(err) }),
      );
    }
  }

  private guest(session: unknown, clientName: string): Guest {
    // An id this process does not know is taken as it is: after a restart the conversation goes on.
    const id = typeof session === 'string' && UUID.test(session) ? session : randomUUID();
    const oldest = this.now() - DAY_MS;
    const known = this.guests.get(id);
    if (known && known.since > oldest) return known;
    for (const guest of this.guests.values()) {
      if (guest.since > oldest && this.guests.size < MAX_GUESTS) break;
      this.guests.delete(guest.id);
      this.codes.delete(guest.code);
    }
    const guest = { id, clientName, code: randomBytes(18).toString('base64url'), since: this.now() };
    this.guests.set(id, guest);
    this.codes.set(guest.code, id);
    return guest;
  }

  private visit(guest: Guest, person: string, sessionless: boolean): GuestVisit {
    const { baseUrl } = this.options;
    const session = sessionless ? { session: guest.id } : {};
    if (guest.apiKey) {
      return {
        ...session,
        authorization: toAuthHeader(guest.apiKey),
        path: '',
        headers: {},
        receipt: () => ({
          signed_in: true,
          ...(guest.moved ? { searches_moved_to_account: guest.moved } : {}),
          ...session,
          note: `This conversation searches on the person's Generect account. A new conversation starts without it, unless the agent is connected to ${baseUrl}/mcp, where the person signs in once.`,
        }),
        refusal: err =>
          err?.status === 401 || err?.status === 404
            ? {
                error: 'The account this conversation is signed in to cannot use the company search.',
                status: err.status,
                next_step: 'Nothing was charged. The person can check the account at https://app.generect.com.',
              }
            : null,
      };
    }
    const sign_in_url = `${baseUrl}/connect/${guest.code}`;
    return {
      ...session,
      authorization: toAuthHeader(this.options.key),
      path: `guest/${guest.id}/`,
      headers: { 'X-Generect-Person': person },
      receipt: meta => ({
        signed_in: false,
        searches_left: meta?.searches_left ?? null,
        resets_at: meta?.resets_at ?? null,
        sign_in_url,
        ...session,
        note: 'No account is connected. To keep these searches and go on after the free ones, the person opens sign_in_url, signs in or signs up, and approves. This conversation then continues on their account.',
      }),
      refusal: err => {
        if (err?.status === 429) {
          return {
            // Any other 429 is about all the guests together: their account has reached a limit of its own.
            error:
              err.body?.code === 'guest_limit'
                ? String(err.detail)
                : 'Other people have used up the free searches for now. Sign in to keep searching.',
            status: 429,
            code: 'guest_limit',
            resets_at: err.body?.resets_at ?? null,
            sign_in_url,
            ...session,
            next_step:
              'Give the person sign_in_url. After they sign in or sign up there and approve, repeat this same call: it runs on their account, and the searches made here are there too.',
          };
        }
        if ([401, 403, 404].includes(err?.status)) {
          return {
            error: 'Searching without an account is closed right now.',
            status: err.status,
            next_step: `Nothing was charged. The agent can be connected to ${baseUrl}/mcp, where the person signs in once.`,
          };
        }
        return null;
      },
    };
  }
}
