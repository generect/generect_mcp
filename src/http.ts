import 'dotenv/config';
import { createApp, apiBase } from './app.js';
import { loadAnalytics } from './analytics.js';
import { VERSION } from './version.js';
import { getPublicKeyJwk, assertEncryptionKeyConfigured } from './auth/index.js';
import { assertEmaConfigured } from './auth/ema.js';

// Entry point (pm2 runs dist/http.js). The routes live in app.ts so tests can run
// them against a fake Generect API without starting a listener.
const port = Number(process.env.MCP_PORT || 3000);

async function start() {
  // Fail fast at startup rather than on the first victim: in production a missing
  // or default security secret throws here, instead of the server silently coming
  // up and issuing forgeable tokens or encrypting with a source-visible key.
  await getPublicKeyJwk();
  assertEncryptionKeyConfigured();
  assertEmaConfigured();

  // Usage analytics stays off unless MCP_POSTHOG_TOKEN is set (src/analytics.ts).
  const analytics = await loadAnalytics({ fetcher: fetch, apiBase });
  if (analytics) {
    // Send queued events before pm2 stops or reloads the process.
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => {
        void analytics.shutdown().finally(() => process.exit(0));
      });
    }
  }

  const app = createApp(fetch, { analytics });
  app.listen(port, () => {
    console.log(`MCP HTTP server listening on port ${port} (v${VERSION})`);
    console.log(`MCP endpoint: http://localhost:${port}/mcp`);
    console.log(`OAuth authorize: http://localhost:${port}/oauth/authorize`);
    console.log(`Protected Resource Metadata: http://localhost:${port}/.well-known/oauth-protected-resource`);
  });
}

start().catch(err => {
  console.error('[startup] fatal:', err instanceof Error ? err.message : err);
  process.exit(1);
});
