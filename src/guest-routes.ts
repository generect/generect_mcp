import { randomUUID } from 'node:crypto';
import express, { NextFunction, Request, Response, Router } from 'express';
import { NodeStreamableHTTPServerTransport, toNodeHandler, toWebRequest } from '@modelcontextprotocol/node';
import {
  CLIENT_INFO_META_KEY,
  createMcpHandler,
  isInitializeRequest,
  isLegacyRequest,
  type McpServer,
} from '@modelcontextprotocol/server';
import { createHandoff } from './auth/storage.js';
import { rateLimitAllow } from './auth/ratelimit.js';
import { GUEST_PATH, type GuestCaller, type GuestDesk } from './guest.js';

// The routes of a search without an account (PVP-91): the MCP endpoint, the link that
// signs the person in, and the page they land on afterwards.

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MAX_SESSIONS = 5_000;
const LINKS_PER_HOUR = 60;
/** Of one address. In a day it cannot open MAX_SESSIONS, which would close the conversations of all the others. */
const REQUESTS_PER_HOUR = 200;

interface Session {
  transport: NodeStreamableHTTPServerTransport;
  since: number;
}

export interface GuestRoutesOptions {
  desk: GuestDesk;
  /** The app's consent page, the one /oauth/authorize uses (MCP_CONSENT_URL). */
  consentUrl: string;
  baseUrl: string;
  createServer: (caller: GuestCaller) => McpServer;
}

export function guestRoutes({ desk, consentUrl, baseUrl, createServer }: GuestRoutesOptions): Router {
  const router = express.Router();
  const sessions = new Map<string, Session>();

  function refuse(res: Response, status: number, message: string) {
    res.status(status).json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null });
  }

  async function open(caller: GuestCaller): Promise<NodeStreamableHTTPServerTransport> {
    for (const [id, session] of sessions) {
      if (session.since > Date.now() - DAY_MS && sessions.size < MAX_SESSIONS) break;
      sessions.delete(id);
      void session.transport.close();
    }
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: id => void sessions.set(id, { transport, since: Date.now() }),
    });
    transport.onclose = () => void sessions.delete(transport.sessionId ?? '');
    await createServer(caller).connect(transport);
    return transport;
  }

  async function serve(req: Request, res: Response) {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (req.method === 'POST' && !(await isLegacyRequest(await toWebRequest(req as any, req.body), req.body))) {
      // No session in this protocol revision: every request introduces its client again.
      const caller = desk.caller(req.ip, req.body?.params?._meta?.[CLIENT_INFO_META_KEY]?.name, true);
      const handler = createMcpHandler(() => createServer(caller), {
        legacy: 'reject',
        onerror: err =>
          console.error(JSON.stringify({ ts: new Date().toISOString(), event: 'mcp_error', error: String(err) })),
      });
      await toNodeHandler(handler)(req as any, res as any, req.body);
      return;
    }

    let transport = sessionId ? sessions.get(sessionId)?.transport : undefined;
    if (!transport && !sessionId && req.method === 'POST' && isInitializeRequest(req.body)) {
      transport = await open(desk.caller(req.ip, req.body.params?.clientInfo?.name, false));
    }
    if (transport) return void (await transport.handleRequest(req as any, res as any, req.body));
    // 404 makes a client start a new session; a request that never had one gets no stream here.
    if (sessionId) return refuse(res, 404, 'Session not found');
    if (req.method === 'POST') return refuse(res, 400, 'Bad Request: No session');
    res.set('Allow', 'POST');
    refuse(res, 405, 'Method not allowed');
  }

  router.all(GUEST_PATH, (req: Request, res: Response, next: NextFunction) => {
    // A client that has a credential is served as at /mcp, by the routes after this one.
    if (req.headers.authorization) return next();
    const address = desk.address(req.ip);
    if (address && !rateLimitAllow(`guest:${address}`, REQUESTS_PER_HOUR, HOUR_MS)) {
      return refuse(res, 429, `Too many requests. Try again in an hour, or connect to ${baseUrl}/mcp and sign in.`);
    }
    serve(req, res).catch(next);
  });

  router.use('/connect', (_req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    });
    next();
  });

  router.get('/connect/done', (req, res) => {
    const page = Object.hasOwn(DONE, String(req.query.result)) ? DONE[String(req.query.result)] : DONE.connected;
    res.send(renderPage(page.title, page.text));
  });

  router.get('/connect/:code', (req, res) => {
    const guest = desk.byCode(req.params.code);
    if (!guest) {
      const page = DONE.expired;
      res.status(404).send(renderPage(page.title, page.text));
      return;
    }
    if (!rateLimitAllow(`connect:${req.ip}`, LINKS_PER_HOUR, HOUR_MS)) {
      res.status(429).send(renderPage('Too many attempts', 'Wait a few minutes and open the link again.'));
      return;
    }
    const done = `${baseUrl}/connect/done`;
    const handoff = createHandoff({
      clientId: 'guest',
      clientName: guest.clientName,
      redirectUri: done,
      codeChallenge: '',
      codeChallengeMethod: '',
      scope: 'generect:api',
      returnsTo: `your chat with ${guest.clientName}`,
      approve: async apiKey => `${done}?result=${(await desk.signIn(guest, apiKey)) ? 'connected' : 'closed'}`,
    });
    const target = new URL(consentUrl);
    target.searchParams.set('handoff', handoff);
    target.searchParams.set('mcp', baseUrl);
    res.redirect(302, target.toString());
  });

  return router;
}

const DONE: Record<string, { title: string; text: string }> = {
  connected: {
    title: 'You are connected',
    text: 'Go back to your agent and carry on. It now searches on your Generect account.',
  },
  closed: {
    title: 'Not open for this account yet',
    text: 'The company search is not available on this Generect account. Your agent can still use its free searches.',
  },
  cancelled: {
    title: 'Not connected',
    text: 'Nothing has changed. Your agent can still use its free searches.',
  },
  expired: {
    title: 'This link does not work any more',
    text: 'It was used already, or a day has passed. Ask your agent for a new one.',
  },
};

/** Plain text only: nothing from a request gets into these pages. */
function renderPage(title: string, text: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title} · Generect</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #14171f; background: #f5f5f7; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; }
    main { background: #fff; border-radius: 12px; max-width: 440px; width: 100%; padding: 40px; }
    h1 { font-size: 24px; line-height: 1.25; font-weight: 600; margin-bottom: 12px; text-wrap: balance; }
    p { font-size: 16px; line-height: 1.55; color: #4b5160; }
  </style>
</head>
<body>
  <main>
    <h1>${title}</h1>
    <p>${text}</p>
  </main>
</body>
</html>`;
}
