import { McpServer } from '@modelcontextprotocol/server';
import { registerTools } from './tools.js';
import { registerUiResource } from './ui.js';
import { VERSION, SERVER_NAME } from './version.js';

type Fetcher = typeof fetch;

// The lists depend on the account (an account without people data sees fewer tools,
// prompts and resources, src/account-view.ts), so they may be kept only for the caller, and no longer than
// the server keeps its own answer about the account (src/access.ts, 5 minutes).
// Protocol revision 2026-07-28 makes ttlMs/cacheScope mandatory on list results;
// without a hint the SDK sends ttlMs 0 (do not cache). 2025-era responses omit them.
export const ACCOUNT_LIST_CACHE = { ttlMs: 5 * 60 * 1000, cacheScope: 'private' as const };

/** One configured server instance; transports decide how many of them live. */
export function createMcpServer(fetcher: Fetcher, apiBase: string, apiKey: string): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: VERSION },
    {
      cacheHints: {
        'tools/list': ACCOUNT_LIST_CACHE,
        'resources/list': ACCOUNT_LIST_CACHE,
        'prompts/list': ACCOUNT_LIST_CACHE,
      },
    },
  );
  registerTools(server, fetcher, apiBase, apiKey);
  registerUiResource(server);
  return server;
}
