import { readFileSync } from 'node:fs';
import type { Request, Response } from 'express';

/**
 * The Generect icon on the connector's own domain. Directories (the Claude
 * connector directory, Glama, ChatGPT) and browsers look for
 * https://mcp.generect.com/favicon.ico when a listing has no icon of its own,
 * and it answered 404 until PVM-26. Same artwork as assets/icon.png, which the
 * MCP Registry entry already uses.
 */
export const FAVICON_PATHS = ['/favicon.ico', '/icon.png', '/apple-touch-icon.png'] as const;

const FILES: Record<(typeof FAVICON_PATHS)[number], { url: URL; type: string }> = {
  '/favicon.ico': { url: new URL('../assets/favicon.ico', import.meta.url), type: 'image/x-icon' },
  '/icon.png': { url: new URL('../assets/icon.png', import.meta.url), type: 'image/png' },
  '/apple-touch-icon.png': { url: new URL('../assets/icon.png', import.meta.url), type: 'image/png' },
};

// Read once: the files are a few KB and never change between deploys.
const cache = new Map<string, Buffer | null>();
function load(path: (typeof FAVICON_PATHS)[number]): Buffer | null {
  if (!cache.has(path)) {
    try {
      cache.set(path, readFileSync(FILES[path].url));
    } catch {
      cache.set(path, null);
    }
  }
  return cache.get(path) ?? null;
}

export function handleFavicon(req: Request, res: Response): void {
  const path = req.path as (typeof FAVICON_PATHS)[number];
  const body = FILES[path] ? load(path) : null;
  if (!body) {
    res.status(404).type('text/plain').send('Not found');
    return;
  }
  res.set('Cache-Control', 'public, max-age=86400');
  res.status(200).type(FILES[path].type).send(body);
}
