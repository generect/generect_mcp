import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ANSWER_BY_MS, ANSWER_HOLDS, DRY, PAGE, findMatches, readNext, said } from '../src/find-matches.ts';

// PVP-97: "find 25" brings 25 companies that fit, or says how many there are; "200 more" goes on with the same search.

interface Index {
  /** The verdict of each company, in the order of the search; `s`: its website never opens. */
  verdicts: string;
  /** Credits the account has; undefined: it does not pay in credits. */
  credits?: number;
  /** Matches the plan allows in one search. */
  limit?: number;
  /** Milliseconds a check takes, and a page of the search. */
  takes?: number;
  pageTakes?: number;
  fail?: (path: string, call: number) => any;
}

/** The API as it answers since pvp-97: the place of the next page is its own, and a search has a company once. */
function api({ verdicts, credits, limit, takes = 0, pageTakes = 0, fail }: Index) {
  const WORDS: Record<string, string> = { m: 'match', u: 'unsure', n: 'no', x: 'unknown', s: 'failed' };
  const calls: Array<{ path: string; body: any; at: number }> = [];
  let place = 0;
  let clock = 0;
  let matches = 0;
  let pages = 0;
  const post = async (path: string, body: any) => {
    calls.push({ path, body, at: clock });
    const error = fail?.(path, calls.length);
    if (error) throw error;
    if (!path) {
      assert.equal('query' in body, !('more_of' in body), 'a request, or the number of a search');
      if (body.query) place = body.offset_by;
      const from = place;
      place = Math.min(place + body.limit_by, verdicts.length);
      pages += 1;
      clock += pageTakes;
      return {
        data: {
          request_id: `page-${pages}`,
          status: 'ok',
          companies: [...verdicts.slice(from, place)].map((_, n) => ({ id: from + n, name: `Co ${from + n}` })),
          has_more: place < verdicts.length,
          filters: {},
        },
        meta: { amount_charged: 0 },
      };
    }
    assert.ok(body.company_ids.length <= PAGE, 'the API checks no more in a call');
    assert.ok(body.seconds >= 5 && body.seconds <= 45, `${body.seconds} seconds`);
    const started = clock;
    // as `credits.reserve`: a check sets aside what it could cost, and another one beside it has what is left
    let hold = Math.min(credits ?? Infinity, 10 * body.company_ids.length);
    if (credits !== undefined) credits -= hold;
    await Promise.resolve();
    const data = body.company_ids.map((id: string) => {
      const company_id = String(id);
      if (limit !== undefined && matches >= limit) return { company_id, stopped: 'limit', credits: 0 };
      if (hold < 10) return { company_id, stopped: 'credits', credits: 0 };
      const verdict = WORDS[verdicts[+id]];
      const cost = verdict === 'match' && credits !== undefined ? 10 : 0;
      if (verdict === 'match') matches += 1;
      hold -= cost;
      return { company_id, verdict, probability: 0.5, ...(credits !== undefined ? { credits: cost } : {}) };
    });
    if (credits !== undefined) credits += hold;
    const late = data.some((row: any) => row.verdict === 'failed');
    clock = Math.max(clock, started + (late ? body.seconds * 1000 : takes));
    return {
      data,
      meta: { amount_charged: 0 },
    };
  };
  return {
    post,
    calls,
    now: () => clock,
    searches: () => calls.filter(c => !c.path),
    checks: () => calls.filter(c => c.path),
    ids: () => place,
  };
}
const third = (n: number) => 'mnn'.repeat(n);
const run = (index: ReturnType<typeof api>, want: number, more: any = {}) =>
  findMatches(index.post, { query: 'cheese makers', want, ...more }, { now: index.now });
const shown = (found: any) => found.rows.map((row: any) => row.company.id);

test('it goes on until it has as many matches as were asked for', async () => {
  const index = api({ verdicts: third(100) });
  const found = await run(index, 25);
  assert.equal(found.stop, 'found');
  assert.ok(found.matched >= 25 && found.matched <= 28, String(found.matched));
  assert.equal(found.checked, index.ids(), 'every company the search gave was read');
  assert.equal(new Set(shown(found)).size, found.checked);
  assert.equal(said(found, 25), `${found.matched} companies that fit, ${found.checked} checked.`);
});

test('the first page is asked for in words, the next ones by the number of the search alone', async () => {
  const index = api({ verdicts: third(100) });
  const found = await run(index, 25, { filters: { countries: ['France'] } });
  const [first, ...rest] = index.searches();
  assert.deepEqual(first.body, {
    query: 'cheese makers',
    limit_by: 25,
    offset_by: 0,
    filters: { countries: ['France'] },
  });
  assert.ok(rest.length > 0);
  for (const { body } of rest) assert.deepEqual(Object.keys(body).sort(), ['limit_by', 'more_of']);
  assert.ok(rest.every(({ body }) => body.more_of === 'page-1' && body.limit_by <= 2 * PAGE));
  assert.equal(found.searchId, 'page-1');
});

test('five times "more" bring no company twice, and lose none', async () => {
  const index = api({ verdicts: third(400) });
  let found = await run(index, 25);
  const all = shown(found);
  for (let n = 0; n < 5; n += 1) {
    found = await run(index, 40, { query: undefined, searchId: found.searchId });
    assert.equal(found.stop, 'found');
    all.push(...shown(found));
  }
  assert.deepEqual(all, [...Array(index.ids()).keys()]);
});

test('no more companies: it says how many there are, and that is all of them', async () => {
  const found = await run(api({ verdicts: 'mnnnm' }), 25);
  assert.deepEqual([found.stop, found.matched, found.checked], ['over', 2, 5]);
  assert.match(
    said(found, 25),
    /^2 companies that fit, 5 checked\. There are no more companies .* Ask the user before trying a wider request/,
  );
  assert.match(said(await run(api({ verdicts: 'mn' }), 25), 25), /^1 company that fits, 2 checked\./);
  const nobody = await run(api({ verdicts: '' }), 25);
  assert.deepEqual([nobody.stop, nobody.checked], ['over', 0]);
  assert.match(said(nobody, 25), /^No more companies were found for this request\. Ask the user before trying a wider/);
});

test('a search that says it has more and brings nothing new is over', async () => {
  let calls = 0;
  const same = { request_id: 'one', status: 'ok', has_more: true, companies: [{ id: 1 }] };
  const found = await findMatches(
    async path => {
      assert.ok((calls += 1) < 20, 'it does not stop');
      return { data: path ? [{ company_id: '1', verdict: 'no' }] : same };
    },
    { query: 'x', want: 10 },
  );
  assert.deepEqual([found.stop, found.checked], ['over', 1]);
});

test('far from the request nothing fits: it stops there and says so', async () => {
  const index = api({ verdicts: 'mm' + 'n'.repeat(1000) });
  const found = await run(index, 25);
  assert.equal(found.stop, 'dry');
  assert.ok(found.checked >= DRY && found.checked <= DRY + 2 + 2 * PAGE, String(found.checked));
  assert.match(said(found, 25), /^2 companies that fit, .* None of the last 75 fits.* Ask the user before/);
  // a company that fits starts the count again
  assert.equal((await run(api({ verdicts: ('n'.repeat(60) + 'm').repeat(8) }), 5)).stop, 'found');
});

test('the answer comes before the client gives up, and the search goes on with the next call', async () => {
  for (const takes of [4_000, 9_000, 15_000, 24_000, 45_000]) {
    const index = api({ verdicts: 'mnnnnnnnnn'.repeat(100), takes });
    const found = await run(index, 50);
    assert.ok(found.stop === 'time', `${takes}: ${found.stop}`);
    assert.ok(index.now() <= ANSWER_BY_MS + 9_000, `${takes}: ${index.now()}`);
    for (const { at, body } of index.checks())
      assert.ok(at + body.seconds * 1000 <= ANSWER_BY_MS || body.seconds === 5, `${at} and ${body.seconds} seconds`);
    assert.match(said(found, 50), /The search is not over: next_page_args goes on with it\.$/);
    const next = await run(index, 50, { query: undefined, searchId: found.searchId });
    assert.equal(shown(next)[0], found.checked);
  }
});

test('a slow search leaves the check the least time the API takes', async () => {
  const index = api({ verdicts: third(100), pageTakes: 48_000 });
  const found = await run(index, 25);
  assert.deepEqual([found.stop, index.checks().map(({ body }) => body.seconds)], ['time', [5, 5]]);
});

test('a website that does not open in time: the company is not counted as checked, and it is not lost', async () => {
  const index = api({ verdicts: 'mnsnm'.repeat(20) });
  const found = await run(index, 25);
  assert.equal(found.stop, 'time');
  assert.ok(index.now() <= ANSWER_BY_MS, String(index.now()));
  const unread = found.rows.filter(row => row.check === undefined).map(row => row.company.id);
  assert.deepEqual(unread, [2, 7, 12, 17, 22]);
  assert.deepEqual([found.matched, found.checked, found.rows.length], [10, 20, 25]);
});

test('a page is read in two checks side by side, a few companies in one', async () => {
  const index = api({ verdicts: third(100) });
  await run(index, 25);
  const [first, second, third_] = index.checks().map(({ body }) => body.company_ids.length);
  assert.deepEqual([first, second], [13, 12]);
  assert.ok(third_ > 13 && third_ <= PAGE, String(third_));
  const few = api({ verdicts: third(100) });
  await run(few, 1);
  assert.equal(few.checks()[0].body.company_ids.length, 3);
});

test('two checks side by side: "no credits left" of one is asked about again', async () => {
  // the first of the two sets aside all 100 credits, and uses 40 of them
  const index = api({ verdicts: third(100), credits: 100 });
  const found = await run(index, 25);
  assert.deepEqual([found.stop, found.matched], ['credits', 10], 'every credit was spent before it said so');
  assert.equal(new Set(shown(found)).size, found.rows.length);
  const stopped = found.rows.filter(row => row.check?.stopped);
  assert.equal(stopped.length, found.rows.length - found.checked);
  // nothing left at all: one more question, and no more
  const spent = api({ verdicts: third(100), credits: 90 });
  assert.deepEqual(
    [(await run(spent, 25)).stop, spent.checks().map(c => c.body.company_ids.length)],
    ['credits', [13, 12, 12, 22, 22, 25]],
  );
  const alone = api({ verdicts: third(100), credits: 0 });
  assert.deepEqual([(await run(alone, 1)).stop, alone.checks().length], ['credits', 1], 'a check that ran alone knows');
  const none = api({ verdicts: third(100), credits: 0 });
  assert.deepEqual([(await run(none, 25)).stop, none.checks().length], ['credits', 3]);
});

test('credits or the plan end it, and what was found stays', async () => {
  const poor = await run(api({ verdicts: 'm'.repeat(100), credits: 40 }), 25);
  assert.deepEqual([poor.stop, poor.matched, poor.checked], ['credits', 4, 4]);
  assert.match(said(poor, 25), /^4 companies that fit, 4 checked\. The account has no credits left/);
  const free = await run(api({ verdicts: 'm'.repeat(100), limit: 25, credits: 1250 }), 40);
  assert.deepEqual([free.stop, free.matched], ['limit', 25]);
  assert.match(said(free, 40), /The search now has as many matches as the plan allows in one search/);
});

test('an account is not charged for many more than it asked for', async () => {
  for (const share of ['m', 'mn', 'mmmn', 'mnn', 'mnnnnnnnnn'])
    for (const want of [1, 2, 3, 5, 10, 25]) {
      const { matched } = await run(api({ verdicts: share.repeat(400), credits: 100_000 }), want);
      assert.ok(matched >= want, `${share} ${want}: ${matched}`);
      assert.ok(matched <= Math.max(want + 7, want * 1.3), `${share} ${want}: ${matched}`);
    }
});

test('how many to read next', () => {
  assert.deepEqual(
    [1, 2, 5, 10, 25, 50].map(n => readNext(n, 0, 0)),
    [3, 6, 8, 10, 25, 25],
  );
  assert.equal(readNext(17, 25, 8), 51 > 2 * PAGE ? 2 * PAGE : 51);
  assert.equal(readNext(1, 25, 24), 2);
  assert.equal(readNext(1, 100, 0), 5, 'a share of one in five at least');
});

test('one answer holds so many; the rest are asked for by the next', async () => {
  const found = await run(api({ verdicts: 'm'.repeat(500) }), 200);
  assert.equal(found.stop, 'found');
  assert.ok(found.matched >= ANSWER_HOLDS && found.matched <= ANSWER_HOLDS + 3, String(found.matched));
  assert.match(said(found, 200), /200 were asked for: next_page_args brings the next ones/);
});

test('a next page that does not come leaves what was found; a first one is an error', async () => {
  const down = Object.assign(new Error('down'), { status: 503, detail: 'Try again.' });
  const found = await run(api({ verdicts: third(100), fail: (_, call) => (call > 3 ? down : null) }), 25);
  assert.deepEqual([found.stop, found.checked, found.error], ['failed', 25, down]);
  await assert.rejects(run(api({ verdicts: third(9), fail: () => down }), 25), /down/);
});

test('another search of the account is being read: it waits for its turn', async () => {
  const busy = Object.assign(new Error('busy'), { status: 429, body: { code: 'at_once' }, detail: 'One at once.' });
  let clock = 0;
  const wait = { now: () => clock, pause: async (ms: number) => void (clock += ms) };
  const index = api({ verdicts: 'm'.repeat(20), fail: (path, call) => (path && call < 5 ? busy : null) });
  const found = await findMatches(index.post, { query: 'x', want: 3 }, wait);
  assert.deepEqual([found.stop, found.matched >= 3, clock], ['found', true, 12_000]);
  // not for ever, and a request too many is another 429
  const never = await findMatches(
    api({ verdicts: 'mm', fail: path => (path ? busy : null) }).post,
    { query: 'x', want: 3 },
    wait,
  );
  assert.deepEqual([never.stop, never.error], ['unchecked', busy]);
  const throttled = Object.assign(new Error('slow down'), { status: 429, body: {} });
  const before = clock;
  await findMatches(
    api({ verdicts: 'mm', fail: path => (path ? throttled : null) }).post,
    { query: 'x', want: 3 },
    wait,
  );
  assert.equal(clock, before);
});

test('a check that fails leaves the companies without verdicts and stops', async () => {
  const index = api({ verdicts: third(100), fail: path => (path ? new Error('no checker') : null) });
  const found = await run(index, 10);
  assert.deepEqual([found.stop, found.checked, found.rows.length], ['unchecked', 0, 10]);
  assert.ok(found.rows.every(row => row.check === undefined));
  // one of the two halves: the other half is good
  const half = await run(
    api({ verdicts: third(100), fail: (_, call) => (call === 3 ? new Error('no checker') : null) }),
    10,
  );
  assert.deepEqual([half.stop, half.checked, half.matched, half.rows.length], ['unchecked', 5, 2, 10]);
});

/** The API with pvp-97 off: a next page has the request and its place, and a check does not hear `seconds`. */
function apiBefore(verdicts: string, broken = false) {
  const calls: Array<{ path: string; body: any }> = [];
  const filters = { description: 'Cheese', countries: ['France'] };
  const pages: any[][] = [];
  const post = async (path: string, body?: any) => {
    calls.push({ path, body });
    if (path.endsWith('/check/'))
      return {
        data: body.company_ids.map((id: string) => ({
          company_id: id,
          verdict: verdicts[+id] === 'm' ? 'match' : 'no',
        })),
      };
    if (path) {
      assert.deepEqual([path, body], ['page-1/', undefined], 'the saved search, with a GET');
      if (broken) throw Object.assign(new Error('gone'), { status: 404, detail: 'Not found.' });
      const [first, ...later] = pages.map(companies => ({ companies }));
      return { data: { query: 'cheese makers', filters, ...first, ...(later.length ? { pages: later } : {}) } };
    }
    if (!body.query)
      throw Object.assign(new Error('400'), { status: 400, detail: { query: ['Describe the companies.'] } });
    if (pages.length) assert.deepEqual([body.more_of, body.filters], ['page-1', filters]);
    const { offset_by: from, limit_by: size } = body;
    const companies = [...verdicts.slice(from, from + size)].map((_, n) => ({ id: from + n }));
    pages.push(companies);
    const data = { request_id: `page-${pages.length}`, status: 'ok', companies, filters };
    return { data: { ...data, has_more: from + size < verdicts.length } };
  };
  return { post, calls, places: () => calls.filter(c => c.body?.query).map(c => c.body.offset_by) };
}

test('pvp-97 is off: one page an answer, and the next call goes on from there', async () => {
  const index = apiBefore(third(20));
  const first = await findMatches(index.post, { query: 'cheese makers', want: 25 });
  assert.deepEqual([first.stop, first.checked, first.error], ['time', 25, undefined]);
  assert.match(said(first, 25), /The search is not over: next_page_args goes on with it\.$/);
  const all = shown(first);
  let found = first;
  while (found.stop === 'time') {
    found = await findMatches(index.post, { searchId: first.searchId, want: 25 });
    assert.equal(found.searchId, 'page-1');
    all.push(...shown(found));
  }
  assert.equal(found.stop, 'over');
  assert.deepEqual(all, [...Array(60).keys()], 'no company twice, and none lost');
  assert.deepEqual(index.places(), [0, 25, 50]);
});

test('pvp-97 is off: a page with nobody on it is the end, or it would be asked for for ever', async () => {
  const { post } = apiBefore('mnn');
  await findMatches(post, { query: 'cheese makers', want: 1 });
  const more = async (path: string, body?: any) => {
    const answer = await post(path, body);
    if (body?.more_of) answer.data.has_more = true;
    return answer;
  };
  assert.equal((await findMatches(more, { searchId: 'page-1', want: 5 })).stop, 'over');
});

test('pvp-97 is off: a search that cannot be read again is an error, and so is any other refusal', async () => {
  await assert.rejects(findMatches(apiBefore('mnn', true).post, { searchId: 'page-1', want: 5 }), /gone/);
  const over = Object.assign(new Error('over'), { status: 400, detail: { offset_by: ['The list ends at 1000.'] } });
  const index = api({ verdicts: third(9), fail: () => over });
  await assert.rejects(run(index, 5, { query: undefined, searchId: 'page-1' }), /over/);
  assert.equal(index.calls.length, 1);
});
