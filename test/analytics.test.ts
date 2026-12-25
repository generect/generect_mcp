import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApp } from '../src/app.ts';
import { resetPriceBookCache } from '../src/pricing.ts';
import { TOOL_ORDER } from '../src/tool-meta.ts';
import {
  PARAMS_KEPT,
  ERROR_TEXT_KEPT,
  keepParameters,
  privacyFilter,
  inferIntent,
  scrubText,
  nodeSupports,
  loadAnalytics,
  createIdentityResolver,
  sdkLogger,
} from '../src/analytics.ts';

// Usage analytics (src/analytics.ts). The unit tests run everywhere; the end-to-end
// test drives the production Express app with the real @posthog/mcp SDK against a
// local capture endpoint, and needs the Node version the SDK declares (>= 22.22).

const extraWith = (authorization: string) => ({ http: { req: { headers: new Headers({ authorization }) } } });

test('analytics: Node gate follows the SDK engines field (>= 22.22.0)', () => {
  assert.equal(nodeSupports('20.20.0'), false);
  assert.equal(nodeSupports('22.21.9'), false);
  assert.equal(nodeSupports('22.22.0'), true);
  assert.equal(nodeSupports('22.23.1'), true);
  assert.equal(nodeSupports('24.0.0'), true);
});

test('analytics: every tool has an explicit argument allow-list and an inferred job', () => {
  for (const name of TOOL_ORDER) {
    assert.ok(PARAMS_KEPT[name], `${name} needs an entry in PARAMS_KEPT (src/analytics.ts)`);
    assert.ok(inferIntent(name, {}), `${name} needs a job in TOOL_JOB (src/analytics.ts)`);
  }
  for (const name of ERROR_TEXT_KEPT) assert.ok(TOOL_ORDER.includes(name), name);
});

test('analytics: only audience filters leave; people, targets and secrets do not', () => {
  assert.deepEqual(
    keepParameters('search_leads', {
      job_titles: ['CTO'],
      locations: ['Germany'],
      exclude_names: ['Zoltan Quaxley'],
      exclude_ids: ['lead-1'],
      company_name: 'Quaxley Corp',
      company_link: 'https://linkedin.com/company/quaxley',
      linkedin_filter_link: 'https://www.linkedin.com/sales/search/people?query=x',
      company_filters: { industries: ['Software'], company_names: ['Quaxley Corp'], exclude_domains: ['quaxley.test'] },
      limit: 25,
    }),
    { job_titles: ['CTO'], locations: ['Germany'], company_filters: { industries: ['Software'] }, limit: 25 },
  );
  assert.deepEqual(
    keepParameters('count_companies', {
      industries: ['Retail'],
      company_names: ['Quaxley Corp'],
      linkedins_links: ['x'],
    }),
    { industries: ['Retail'] },
  );
  assert.deepEqual(
    keepParameters('generate_email', {
      first_name: 'Zoltan',
      last_name: 'Quaxley',
      domain: 'quaxley.test',
      timeout_ms: 9,
    }),
    { timeout_ms: 9 },
  );
  assert.equal(keepParameters('validate_email', { emails: ['z@quaxley.test'] }), undefined);
  assert.equal(keepParameters('start_bulk_job', { items: [{ email: 'z@quaxley.test' }] }), undefined);
  assert.deepEqual(
    keepParameters('create_webhook', { url: 'https://hooks.test/x', secret: 's3', events: ['job.done'] }),
    {
      events: ['job.done'],
    },
  );
  assert.equal(keepParameters('some_future_tool', { job_titles: ['CTO'] }), undefined);
  assert.deepEqual(keepParameters('count_leads', JSON.stringify({ job_titles: ['CEO'], exclude_names: ['Z'] })), {
    job_titles: ['CEO'],
  });
});

test('analytics: inferred intent names the job and the audience, never a person', () => {
  assert.equal(
    inferIntent('search_leads', {
      job_titles: ['CTO', 'VP Engineering'],
      locations: ['Germany'],
      company_name: 'Quaxley Corp',
      exclude_names: ['Zoltan Quaxley'],
      company_filters: { industries: ['Software'] },
    }),
    'pull people for an audience; job titles: CTO, VP Engineering; industries: Software; locations: Germany',
  );
  assert.equal(
    inferIntent('generate_email', { first_name: 'Zoltan', last_name: 'Quaxley' }),
    "find a person's work email",
  );
  assert.equal(inferIntent('unknown_tool', {}), null);
});

test('analytics: the last filter drops results, foreign error text and $exception of person tools', () => {
  // The shape @posthog/mcp 1.15 really sends: the whole JSON-RPC request.
  const request = (tool: string, args: Record<string, unknown>) => ({
    request: {
      id: 7,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: tool, arguments: args, _meta: { 'openai/userLocation': { city: 'Haifa', country: 'IL' } } },
    },
  });
  const call = (tool: string, extra: Record<string, unknown> = {}) => ({
    event: '$mcp_tool_call',
    distinct_id: 'buyer@customer.test',
    properties: {
      $mcp_tool_name: tool,
      $mcp_parameters: request(tool, { job_titles: ['CTO'], emails: ['z@quaxley.test'] }),
      $mcp_response: { content: [{ type: 'text', text: 'z@quaxley.test' }] },
      $mcp_error_message: 'bad address z@quaxley.test',
      ...extra,
    },
  });

  const person = privacyFilter(call('validate_email'))!;
  assert.equal('$mcp_parameters' in person.properties!, false);
  assert.equal('$mcp_response' in person.properties!, false);
  assert.equal('$mcp_error_message' in person.properties!, false);
  assert.equal(person.properties!.is_internal, false);

  const search = privacyFilter(call('search_leads'))!;
  assert.deepEqual(search.properties!.$mcp_parameters, {
    request: { method: 'tools/call', params: { name: 'search_leads', arguments: { job_titles: ['CTO'] } } },
  });
  assert.ok(!JSON.stringify(search).includes('Haifa'), 'the request _meta is not sent');
  // A custom dispatcher would pass the bare arguments.
  const bare = privacyFilter({
    ...call('count_leads'),
    properties: { $mcp_tool_name: 'count_leads', $mcp_parameters: { job_titles: ['CEO'], exclude_names: ['Z Q'] } },
  })!;
  assert.deepEqual((bare.properties!.$mcp_parameters as any).request.params.arguments, { job_titles: ['CEO'] });
  assert.equal(search.properties!.$mcp_error_message, 'bad address [redacted]');
  assert.equal('$mcp_response' in search.properties!, false);

  const exception = (tool: string) => ({ event: '$exception', distinct_id: 'x', properties: { $mcp_tool_name: tool } });
  assert.equal(privacyFilter(exception('generate_email')), null);
  assert.equal(privacyFilter(exception('count_leads')), null);

  const internal = privacyFilter({ event: '$mcp_tool_call', distinct_id: 'dev@generect.com', properties: {} })!;
  assert.equal(internal.properties!.is_internal, true);
});

test('analytics: error text loses every argument value that was not kept, and emails', () => {
  const original = { job_titles: ['CTO'], company_name: 'Quaxley Corp', exclude_names: ['Zoltan Quaxley'] };
  const kept = keepParameters('search_leads', original);
  assert.equal(
    scrubText('No match for CTO at Quaxley Corp without Zoltan Quaxley; ask zq@quaxley.test', original, kept),
    'No match for CTO at [redacted] without [redacted]; ask [redacted email]',
  );
  assert.equal(scrubText('x Quaxley Corp', JSON.stringify(original), kept), 'x [redacted]');
  assert.equal(scrubText('limit 25 is too high', { limit: 25 }, { limit: 25 }), 'limit 25 is too high');
});

test('analytics: SDK trouble reaches the log as a warning, its per-call chatter does not', () => {
  const logs: Record<string, unknown>[] = [];
  const quiet = sdkLogger(entry => logs.push(entry));
  // Messages as @posthog/mcp 1.15 writes them.
  const chatter = [
    'Captured PostHog event evt_01 | mcp:tools/list | 470 ms | identified',
    'Captured event "$mcp_tool_call" for session s1',
    'Successfully set up listener for new tool registrations',
    'Tool search_leads already processed, skipping re-wrap',
    'instrument() - Server already instrumented, skipping initialization',
  ];
  const trouble = [
    'Warning: PostHog MCP analytics failed to publish tool event - TypeError: x',
    'WARN: Tool "search_leads" already has \'context\' parameter. Skipping context injection.',
    'Failed to flush PostHog events: Error: socket hang up',
    'Failed to capture PostHog event evt_02: RangeError: too big',
    'intentFallback callback error: boom',
    'beforeSend threw for event $mcp_tool_call; dropping it: TypeError: x',
    'PostHog MCP analytics SDK Compatibility: This version only supports Model Context Protocol TypeScript SDK v1.11 and above.',
  ];
  for (const m of [...chatter, ...trouble]) quiet(m);
  assert.deepEqual(logs, trouble.map(message => ({ status: 'warning', message })));

  const all: Record<string, unknown>[] = [];
  const debug = sdkLogger(entry => all.push(entry), true);
  for (const m of [...chatter, ...trouble]) debug(m);
  assert.equal(all.length, chatter.length + trouble.length);
  assert.ok(all.every(e => e.status === 'debug'));
});

// Every message the installed @posthog/mcp can log is either kept as a warning or known chatter.
// An SDK upgrade that adds a message in new wording fails here instead of being dropped unseen.
const SDK_SRC = path.join(process.cwd(), 'node_modules', '@posthog', 'mcp', 'src');
const SDK_CHATTER = [
  /^Agent feedback reported/, // collectFeedback is off
  /^Captured (PostHog )?event /, // one line per event
  /^instrument\(\) - Server already instrumented, skipping/,
  /^Missing tool reported:/, // reportMissing is off
  /^resultProperties returned a promise/, // resultProperties is not used
  /^Successfully set up listener for new tool registrations/, // one line per session
  /^Tool \$\{[^}]+\} (already processed|callback already wrapped), skipping/,
];
test('analytics: every @posthog/mcp logger message is either a kept warning or known chatter', { skip: !fs.existsSync(SDK_SRC) && '@posthog/mcp source not installed' }, () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.endsWith('.ts')) files.push(p);
    }
  };
  walk(SDK_SRC);
  const messages = new Set<string>();
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    // logger('...') written literally, and messages built in a variable first (`const message = ...`).
    for (const m of src.matchAll(/logger\(\s*[`'"]([^`'"]{0,160})/g)) messages.add(m[1]);
    for (const m of src.matchAll(/const message =\s*[`'"]([^`'"]{0,160})/g)) messages.add(m[1]);
  }
  assert.ok(messages.size >= 20, `found only ${messages.size} SDK logger messages; did the SDK layout change?`);
  for (const message of messages) {
    const kept: unknown[] = [];
    sdkLogger(entry => kept.push(entry))(message);
    assert.ok(kept.length === 1 || SDK_CHATTER.some(re => re.test(message)), `unclassified @posthog/mcp message: ${message}`);
  }
});

test('analytics: stays off, and says why, without a project token, on an old Node or without the SDK', async () => {
  const logs: Array<Record<string, unknown>> = [];
  const log = (entry: Record<string, unknown>) => logs.push(entry);
  const fakeSdk = async () => ({ instrument() {}, PostHog: class {} });

  assert.equal(await loadAnalytics({ env: {}, log, importSdk: fakeSdk }), null);
  assert.equal(await loadAnalytics({ env: { MCP_POSTHOG_TOKEN: 'phx_personalkey' }, log, importSdk: fakeSdk }), null);
  assert.equal(
    await loadAnalytics({ env: { MCP_POSTHOG_TOKEN: 'phc_abc' }, nodeVersion: '20.20.0', log, importSdk: fakeSdk }),
    null,
  );
  const missing = async () => {
    throw new Error("Cannot find package '@posthog/mcp'");
  };
  assert.equal(
    await loadAnalytics({ env: { MCP_POSTHOG_TOKEN: 'phc_abc' }, nodeVersion: '22.22.0', log, importSdk: missing }),
    null,
  );
  assert.deepEqual(
    logs.map(l => [l.status, String(l.reason).split(' ').slice(0, 2).join(' ')]),
    [
      ['off', 'MCP_POSTHOG_TOKEN is'],
      ['off', 'MCP_POSTHOG_TOKEN is'],
      ['off', 'Node 20.20.0'],
      ['off', '@posthog/mcp could'],
    ],
  );
  assert.ok(String(logs[1].reason).includes('project token'));
  for (const l of logs)
    assert.ok(!JSON.stringify(l).includes('phx_personalkey') && !JSON.stringify(l).includes('phc_abc'));

  const on = await loadAnalytics({
    env: { MCP_POSTHOG_TOKEN: 'phc_abc' },
    nodeVersion: '22.22.0',
    log,
    importSdk: fakeSdk,
  });
  assert.ok(on);
  assert.equal(logs.at(-1)!.status, 'on');
});

test('analytics: one /accounts/me/ lookup per key, cached, misses remembered briefly', async () => {
  const calls: string[] = [];
  let clock = 0;
  const api = (async (url: string, init: any) => {
    calls.push(new Headers(init.headers).get('authorization')!);
    const key = calls.at(-1)!.replace('Token ', '');
    if (key === 'bad') return new Response('{"detail":"Invalid token."}', { status: 401 });
    return new Response(JSON.stringify({ data: { email: ` Buyer.${key}@Customer.test ` } }), { status: 200 });
  }) as unknown as typeof fetch;
  const identify = createIdentityResolver(api, 'https://api.example.test', {
    now: () => clock,
    ttlMs: 1000,
    missTtlMs: 10,
  });

  const [a, b] = await Promise.all([identify({}, extraWith('Bearer k1')), identify({}, extraWith('Token k1'))]);
  assert.deepEqual(a, { distinctId: 'buyer.k1@customer.test' });
  assert.deepEqual(b, a);
  assert.deepEqual(await identify({}, extraWith('k1')), a);
  assert.equal(calls.length, 1, 'concurrent and repeated calls share one lookup');
  assert.equal(calls[0], 'Token k1');

  assert.equal(await identify({}, extraWith('Bearer bad')), null);
  assert.equal(await identify({}, extraWith('Bearer bad')), null);
  assert.equal(calls.length, 2, 'a miss is remembered');
  clock = 11;
  assert.equal(await identify({}, extraWith('Bearer bad')), null);
  assert.equal(calls.length, 3, 'and looked up again after missTtlMs');

  assert.equal(await identify({}, {}), null, 'no header, no identity');
  clock = 2000;
  await identify({}, extraWith('Bearer k1'));
  assert.equal(calls.length, 4, 'a found email is reused for ttlMs only');
});

test('analytics: an OAuth grant is cached by its sub, across refreshed tokens, with no secret hashed', async () => {
  const jwt = await import('../src/auth/jwt.ts');
  const seen: string[] = [];
  const api = (async (_url: string, init: any) => {
    seen.push(new Headers(init.headers).get('authorization')!);
    return new Response(JSON.stringify({ data: { email: 'grant@customer.test' } }), { status: 200 });
  }) as unknown as typeof fetch;
  const identify = createIdentityResolver(api, 'https://api.example.test');

  const first = await jwt.generateAccessToken('grant-api-key', 'grant-1', 'client-1');
  const refreshed = await jwt.generateAccessToken('grant-api-key', 'grant-1', 'client-1');
  assert.notEqual(first, refreshed);
  assert.deepEqual(await identify({}, extraWith(`Bearer ${first}`)), { distinctId: 'grant@customer.test' });
  assert.deepEqual(await identify({}, extraWith(`Bearer ${refreshed}`)), { distinctId: 'grant@customer.test' });
  assert.deepEqual(seen, ['Token grant-api-key'], 'one lookup per grant, with the API key inside the token');
  assert.equal(await identify({}, extraWith('Bearer a.b.c')), null, 'an unverifiable token has no identity');
});

// ---------------------------------------------------------------------------
// End to end: real SDK, real app, local capture endpoint
// ---------------------------------------------------------------------------

// Made-up people and targets. None of these strings may reach PostHog.
const SENTINELS = ['Zoltan', 'Quaxley', 'quaxley', 'zq@', 'Spaceship Inc'];

test(
  'analytics end to end: tools/list and results unchanged, nothing personal leaves, calls attributed',
  { skip: nodeSupports() ? false : `needs Node >= 22.22 for @posthog/mcp (running ${process.versions.node})` },
  async () => {
    const bodies: string[] = [];
    const capture = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        let raw = Buffer.concat(chunks);
        if (/gzip/.test(String(req.headers['content-encoding'] ?? ''))) raw = zlib.gunzipSync(raw);
        bodies.push(raw.toString('utf8'));
        // Capture V1 (posthog-node 6) reads per-event results; none listed = all accepted.
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"results":{}}');
      });
    });
    capture.listen(0, '127.0.0.1');
    await new Promise(r => capture.once('listening', r));
    const captureBase = `http://127.0.0.1:${(capture.address() as AddressInfo).port}`;

    const me: string[] = [];
    const api = (async (url: string) => {
      const u = String(url);
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      if (/accounts\/me\//.test(u)) {
        me.push(u);
        return json({ data: { email: 'Buyer@Customer.test' } });
      }
      if (/tiers\/my-tier/.test(u)) return json({ current_tier: { name: '3', service_prices: { api_cached: 0.01 } } });
      if (/email\/validate/.test(u)) return json({ detail: 'Undeliverable: zq@quaxley.test' }, 400);
      if (/companies/.test(u)) return json({ detail: 'Unknown industry "Spaceships" next to Spaceship Inc' }, 400);
      return json({
        data: { results_count: 42, email: 'zq@quaxley.test', full_name: 'Zoltan Quaxley' },
        meta: { amount_charged: 0 },
      });
    }) as unknown as typeof fetch;

    const logs: Array<Record<string, unknown>> = [];
    const analytics = await loadAnalytics({
      env: { MCP_POSTHOG_TOKEN: 'phc_test123', MCP_POSTHOG_HOST: captureBase },
      fetcher: api,
      apiBase: 'https://api.generect.com',
      clientOptions: { flushAt: 1, flushInterval: 0 },
      log: entry => logs.push(entry),
    });
    assert.ok(analytics, JSON.stringify(logs));

    const servers: Server[] = [];
    const listen = async (app: ReturnType<typeof createApp>) => {
      const s = app.listen(0, '127.0.0.1');
      servers.push(s);
      await new Promise(r => s.once('listening', r));
      return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    };
    const on = await listen(createApp(api, { analytics }));
    const off = await listen(createApp(api));

    const connect = async (base: string, mode: any) => {
      const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: 'Bearer customer-key' } },
      });
      const client = new Client({ name: 'analytics-test', version: '0' }, { versionNegotiation: { mode } });
      await client.connect(transport);
      return client;
    };

    const prevLog = process.env.MCP_LOG;
    process.env.MCP_LOG = '0';
    try {
      for (const mode of ['legacy', { pin: '2026-07-28' }] as const) {
        resetPriceBookCache();
        const a = await connect(on, mode);
        const b = await connect(off, mode);
        try {
          // Directory reviewers read tools/list: it must not change at all.
          assert.deepEqual((await a.listTools()).tools, (await b.listTools()).tools);

          const countArgs = {
            job_titles: ['CEO'],
            exclude_names: ['Zoltan Quaxley'],
            company_name: 'Quaxley Corp',
            linkedin_filter_link: 'https://www.linkedin.com/sales/search/people?q=quaxley',
          };
          const ra: any = await a.callTool({ name: 'count_leads', arguments: countArgs });
          const rb: any = await b.callTool({ name: 'count_leads', arguments: countArgs });
          assert.deepEqual(ra, rb, 'results are the same with analytics on');

          await a.callTool({
            name: 'generate_email',
            arguments: { first_name: 'Zoltan', last_name: 'Quaxley', domain: 'quaxley.test' },
          });
          const failed: any = await a.callTool({ name: 'validate_email', arguments: { emails: ['zq@quaxley.test'] } });
          assert.equal(failed.isError, true);
          const searchFailed: any = await a.callTool({
            name: 'count_companies',
            arguments: { industries: ['Software Development'], company_names: ['Spaceship Inc'] },
          });
          assert.equal(searchFailed.isError, true);
        } finally {
          await a.close();
          await b.close();
        }
      }
    } finally {
      if (prevLog === undefined) delete process.env.MCP_LOG;
      else process.env.MCP_LOG = prevLog;
      await analytics!.shutdown();
      for (const s of servers) await new Promise<void>(r => s.close(() => r()));
      await new Promise<void>(r => capture.close(() => r()));
    }

    const raw = bodies.join('\n');
    const events: any[] = bodies.flatMap(b => {
      const parsed = JSON.parse(b);
      for (const key of ['batch', 'events', 'data']) if (Array.isArray(parsed?.[key])) return parsed[key];
      return Array.isArray(parsed) ? parsed : [parsed];
    });
    assert.ok(events.length > 0, 'events reached the capture endpoint');

    // Personal data: none of the made-up person's or target's strings, anywhere.
    const where = (needle: string) =>
      events
        .flatMap(e =>
          Object.entries(e.properties ?? {})
            .filter(([, v]) => JSON.stringify(v ?? null).includes(needle))
            .map(([k, v]) => `${e.event}.${k} = ${JSON.stringify(v).slice(0, 300)}`),
        )
        .join('\n');
    for (const s of SENTINELS) assert.ok(!raw.includes(s), `"${s}" leaked to PostHog:\n${where(s)}`);
    assert.ok(!raw.includes('$mcp_response'), 'no tool results');
    assert.ok(!raw.includes('customer-key'), 'no API key');

    const calls = events.filter(e => e.event === '$mcp_tool_call');
    const byTool = (name: string) => calls.filter(e => e.properties?.$mcp_tool_name === name);
    for (const name of ['count_leads', 'generate_email', 'validate_email', 'count_companies']) {
      assert.equal(byTool(name).length, 2, `${name}: one event per protocol era`);
    }
    for (const e of calls) {
      assert.equal(e.distinct_id, 'buyer@customer.test', 'attributed to the account email');
      // Capture V1 (posthog-node 6) carries it as a per-event option, not a property.
      assert.equal(e.options?.process_person_profile, false, 'no person profile');
      assert.equal(e.properties.is_internal, false);
    }

    // Kept on purpose: audience filters and inferred intent of a search.
    const argsOf = (e: any) => e.properties.$mcp_parameters?.request?.params?.arguments;
    for (const e of byTool('count_leads')) {
      assert.deepEqual(argsOf(e), { job_titles: ['CEO'] });
      assert.equal(e.properties.$mcp_intent, 'size an audience of people; job titles: CEO');
      assert.equal(e.properties.$mcp_intent_source, 'inferred');
    }
    for (const e of byTool('generate_email')) {
      assert.equal(e.properties.$mcp_parameters, undefined, 'generate_email keeps no argument here');
      assert.equal(e.properties.$mcp_intent, "find a person's work email");
    }
    for (const e of byTool('validate_email')) {
      assert.equal(e.properties.$mcp_is_error, true);
      assert.equal(e.properties.$mcp_error_message, undefined);
    }
    // A failed search keeps its error text, so the filter is not dropping everything.
    for (const e of byTool('count_companies')) {
      assert.equal(e.properties.$mcp_is_error, true);
      assert.deepEqual(argsOf(e), { industries: ['Software Development'] });
      assert.match(String(e.properties.$mcp_error_message), /Spaceships/);
      assert.match(String(e.properties.$mcp_error_message), /\[redacted\]/);
    }
    assert.equal(events.filter(e => e.event === '$exception').length, 0, 'no $exception events');

    assert.equal(me.length, 1, 'one /accounts/me/ lookup for the key across both eras');
    assert.equal(logs.find(l => l.status === 'on')?.host, captureBase);
  },
);
