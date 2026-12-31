// ---------------------------------------------------------------------------
// "Find 25" means 25 companies that fit (PVP-97)
// ---------------------------------------------------------------------------
// The search brings the likeliest companies and each is checked on its website; about one in three fits. So the
// server goes on, page after page of one search, until it has as many matches as were asked for. The API keeps the
// place and leaves out what the search has shown (`more_of`, api_parser pvp-97), so "200 more" is the number of the
// search and nothing else.

/** Companies read first: what fits is paid for, and nobody knows yet how many do. The API checks no more in a call. */
export const PAGE = 25;
/** Companies read at once later on: a page in two checks side by side, as many as the app runs. */
const ROUND = 2 * PAGE;
/** Fewer than this are one check: the API reads eight websites at a time. */
const SPLIT_FROM = 9;
/** Matches in one answer: about as much text as a model reads in one piece. The rest come with the next call. */
export const ANSWER_HOLDS = 50;
/** The whole answer. ChatGPT drops a call after a minute, and what was found by then is paid for and never seen. */
export const ANSWER_BY_MS = 50_000;
/** The least time that is worth another page: about 3 seconds for the page and 10 for its websites. */
const ROUND_NEEDS_MS = 15_000;
/** How long the API waits for the websites of a check, in seconds. */
const CHECK_WAITS = { least: 5, most: 45 };
/** So many in a row that do not fit: the ones after them are further still from the request. */
export const DRY = 75;
/** So many pages in a row without a new company: the search has shown all it has, whatever `has_more` says. */
const EMPTY_PAGES = 3;
/** The plan reads so many searches at once: it asks again after this, as the app does. */
const TURN_AFTER_MS = 4_000;

/** Asks the API; without a body it is a GET. */
export type Post = (path: string, body?: unknown) => Promise<any>;

/** Why it stopped. `failed`: the next page did not come, and what was found before it is still good. */
export type Stop = 'found' | 'over' | 'dry' | 'time' | 'credits' | 'limit' | 'failed' | 'declined' | 'unchecked';

export interface Found {
  /** The number of the search: of its first page. */
  searchId: string | undefined;
  /** The companies that came, each with its row of the check; without one when its website was not read. */
  rows: Array<{ company: any; check: any }>;
  matched: number;
  /** Companies whose website was looked at. */
  checked: number;
  stop: Stop;
  /** What the API said when a page or a check did not come. */
  error?: any;
  /** Every answer of the API, searches and checks, for what they cost. */
  answers: any[];
  /** The first answer of this call: how the request was read. */
  first: any;
}

/**
 * How many companies to read next. The first time as many as are wanted, and at least a few; then by the share that
 * fitted so far, taken to be no less than one in five. An account that pays for matches gets few it did not ask for.
 */
export function readNext(missing: number, read: number, matched: number): number {
  if (!read) return Math.min(PAGE, Math.max(missing, Math.min(8, missing * 3)));
  const share = Math.max(0.2, (matched + 1) / (read + 2));
  return Math.min(ROUND, Math.ceil(missing / share));
}

/** An API with pvp-97 off takes no number alone: it says that the request is missing. */
const wantsRequest = (error: any): boolean => error?.status === 400 && Boolean(error.detail?.query);

/** A next page as the app asks for it: the saved search has the request, and the place is after all it has shown. */
async function nextByRequest(post: Post, searchId: string, size: number): Promise<any> {
  const { query, filters, companies, pages = [] } = (await post(`${encodeURIComponent(searchId)}/`))?.data ?? {};
  const shown = [{ companies }, ...pages].reduce((n: number, page: any) => n + (page.companies?.length ?? 0), 0);
  return post('', { more_of: searchId, query, filters, limit_by: size, offset_by: shown });
}

/** The next companies of an earlier search. */
export async function nextPage(post: Post, searchId: string, size: number): Promise<any> {
  try {
    return await post('', { more_of: searchId, limit_by: size });
  } catch (error) {
    if (!wantsRequest(error)) throw error;
    return nextByRequest(post, searchId, size);
  }
}

export async function findMatches(
  post: Post,
  ask: { query?: string; filters?: unknown; offset?: number; searchId?: string; want: number },
  {
    say = () => {},
    now = Date.now,
    pause = ms => new Promise(done => setTimeout(done, ms)),
    onlyOnePage = false,
  }: {
    say?: (text: string) => void;
    now?: () => number;
    pause?: (ms: number) => Promise<void>;
    onlyOnePage?: boolean;
  } = {},
): Promise<Found> {
  const until = now() + ANSWER_BY_MS;
  const left = () => until - now();
  const want = Math.min(ask.want, ANSWER_HOLDS);
  const seen = new Set<string>();
  const found: Found = {
    searchId: ask.searchId,
    rows: [],
    matched: 0,
    checked: 0,
    stop: 'found',
    answers: [],
    first: undefined,
  };
  // With pvp-97 off a check takes no `seconds`, so a second page could outlast the client: one page an answer.
  let onePage = onlyOnePage;
  let dry = 0;
  let empty = 0;

  const search = (size: number) =>
    found.searchId
      ? post('', { more_of: found.searchId, limit_by: size })
      : post('', {
          query: ask.query,
          limit_by: size,
          offset_by: ask.offset ?? 0,
          ...(ask.filters ? { filters: ask.filters } : {}),
        });

  /** The rows of some companies of a page. It waits its turn while the account reads another search. */
  const check = async (pageId: string, ids: string[]): Promise<any[]> => {
    for (;;) {
      const seconds = Math.min(CHECK_WAITS.most, Math.max(CHECK_WAITS.least, Math.floor(left() / 1000)));
      try {
        const answer = await post(`${encodeURIComponent(pageId)}/check/`, { company_ids: ids, seconds });
        found.answers.push(answer);
        return Array.isArray(answer?.data) ? answer.data : [];
      } catch (error: any) {
        const waits = error?.status === 429 && error.body?.code === 'at_once' && left() >= ROUND_NEEDS_MS;
        if (!waits) throw error;
        say('waiting for another search of the account');
        await pause(TURN_AFTER_MS);
      }
    }
  };

  /**
   * The rows of a page, its halves side by side. The first of two checks sets aside all the credits that are left,
   * so the other says there are none: only a check that ran alone knows. What was stopped is asked about again.
   */
  const checkPage = async (pageId: string, ids: string[]) => {
    const half = Math.ceil(ids.length / 2);
    const parts = ids.length < SPLIT_FROM ? [ids] : [ids.slice(0, half), ids.slice(half)];
    const rows = new Map<string, any>();
    const keep = (some: any[]) => some.forEach(row => rows.set(String(row.company_id), row));
    let error: any;
    for (const part of await Promise.allSettled(parts.map(part => check(pageId, part)))) {
      if (part.status === 'fulfilled') keep(part.value);
      else error ??= part.reason;
    }
    const stopped = ids.filter(id => rows.get(id)?.stopped);
    if (parts.length > 1 && !error) {
      for (let n = 0; n < stopped.length; n += PAGE) {
        const some = stopped.slice(n, n + PAGE);
        try {
          keep(await check(pageId, some));
        } catch (reason) {
          error = reason;
        }
        if (error || some.some(id => rows.get(id)?.stopped)) break;
      }
    }
    return { rows, error };
  };

  for (;;) {
    let answer: any;
    const size = readNext(want - found.matched, found.checked, found.matched);
    try {
      answer = await search(size);
    } catch (error) {
      onePage = found.searchId !== undefined && wantsRequest(error);
      if (onePage && found.answers.length) return { ...found, stop: 'time' };
      // nothing at all to show: the caller says what the API said
      if (!onePage && !found.answers.length) throw error;
      if (!onePage) return { ...found, stop: 'failed', error };
      answer = await nextByRequest(post, found.searchId!, size);
    }
    found.answers.push(answer);
    const data = answer?.data ?? {};
    found.first ??= data;
    found.searchId ??= data.request_id;
    if (data.status === 'declined') return { ...found, stop: 'declined' };

    const companies = (Array.isArray(data.companies) ? data.companies : []).filter(
      (company: any) => !seen.has(String(company.id)),
    );
    const ids: string[] = companies.map((company: any) => String(company.id));
    ids.forEach(id => seen.add(id));
    empty = ids.length ? 0 : empty + 1;
    const { rows, error } = ids.length ? await checkPage(data.request_id, ids) : { rows: new Map(), error: undefined };
    let stopped: 'credits' | 'limit' | undefined;
    for (const company of companies) {
      const row = rows.get(String(company.id));
      if (row?.stopped) stopped ??= row.stopped === 'credits' ? 'credits' : 'limit';
      const read = row && !row.stopped && row.verdict !== 'failed';
      found.rows.push({ company, check: read || row?.stopped ? row : undefined });
      if (!read) continue;
      found.checked += 1;
      dry = row.verdict === 'match' ? 0 : dry + 1;
      if (row.verdict === 'match') found.matched += 1;
    }
    say(`${found.matched} of ${want} found, ${found.checked} companies checked`);

    if (found.matched >= want) return { ...found, stop: 'found' };
    if (stopped) return { ...found, stop: stopped };
    if (error) return { ...found, stop: 'unchecked', error };
    if (!data.has_more || empty >= (onePage ? 1 : EMPTY_PAGES)) return { ...found, stop: 'over' };
    if (dry >= DRY) return { ...found, stop: 'dry' };
    if (onePage || left() < ROUND_NEEDS_MS) return { ...found, stop: 'time' };
  }
}

const companies = (n: number) => `${n} ${n === 1 ? 'company' : 'companies'}`;

/** A wider request is the person's to make: an agent that made five of its own brought and paid for the same again. */
const WIDER = 'Ask the user before trying a wider request: it is a new search and can bring the same companies again.';

/** What the person is told: how many there are, how many were looked at, and why there are not more. */
export function said(found: Found, wanted: number): string {
  const { matched, checked, stop, rows } = found;
  const counted = `${companies(matched)} that fit${matched === 1 ? 's' : ''}, ${checked} checked.`;
  switch (stop) {
    case 'found':
      return matched < wanted ? `${counted} ${wanted} were asked for: next_page_args brings the next ones.` : counted;
    case 'over':
      if (!rows.length) return `No more companies were found for this request. ${WIDER}`;
      return `${counted} There are no more companies to check for this request. ${WIDER}`;
    case 'dry':
      return `${counted} None of the last ${DRY} fits, and the next ones are further still from the request. ${WIDER}`;
    case 'time':
      return `${counted} The search is not over: next_page_args goes on with it.`;
    case 'credits':
      return `${counted} The account has no credits left this month, so the rest were not checked.`;
    case 'limit':
      return `${counted} The search now has as many matches as the plan allows in one search.`;
    case 'failed':
      return `${counted} The next companies did not come; next_page_args asks for them again.`;
    default:
      return checked ? counted : '';
  }
}
