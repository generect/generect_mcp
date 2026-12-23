import { McpServer } from '@modelcontextprotocol/server';
import { registerTools } from './tools.js';
import { registerUiResource } from './ui.js';
import type { GuestCaller } from './guest.js';
import { VERSION, SERVER_NAME } from './version.js';

type Fetcher = typeof fetch;

// The resource list depends on nothing per user or per request, so clients and
// the caches in front of them may share it for a while. The tool and prompt lists
// depend on the account since 0.16.0 (an account without people data sees fewer,
// src/account-view.ts), so they may be kept only for the caller, and no longer than
// the server keeps its own answer about the account (src/access.ts, 5 minutes).
// Protocol revision 2026-07-28 makes ttlMs/cacheScope mandatory on list results;
// without a hint the SDK sends ttlMs 0 (do not cache). 2025-era responses omit them.
export const LIST_CACHE = { ttlMs: 10 * 60 * 1000, cacheScope: 'public' as const };
export const ACCOUNT_LIST_CACHE = { ttlMs: 5 * 60 * 1000, cacheScope: 'private' as const };

/** Read by the agent when it connects without an account (src/guest.ts). */
export const GUEST_INSTRUCTIONS =
  'Generect finds companies by what they do, asked for in plain words, and checks each one on its own website. Search right away: no account, key or payment is needed for the free searches of the day. Every answer says how many are left and has a link. When the person opens it, signs in or signs up and approves, the same conversation goes on with their account and its limits.';

/** The server for somebody who has no account yet: the company search alone. */
export function createGuestServer(fetcher: Fetcher, apiBase: string, guest: GuestCaller): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: VERSION },
    { cacheHints: { 'tools/list': LIST_CACHE }, instructions: GUEST_INSTRUCTIONS },
  );
  registerTools(server, fetcher, apiBase, '', guest);
  return server;
}

/** One configured server instance; transports decide how many of them live. */
export function createMcpServer(fetcher: Fetcher, apiBase: string, apiKey: string): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: VERSION },
    {
      cacheHints: {
        'tools/list': ACCOUNT_LIST_CACHE,
        'resources/list': LIST_CACHE,
        'prompts/list': ACCOUNT_LIST_CACHE,
      },
    },
  );
  registerTools(server, fetcher, apiBase, apiKey);
  registerUiResource(server);
  return server;
}
