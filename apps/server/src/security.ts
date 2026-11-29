import crypto from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

/**
 * Guards for a server that only ever talks to its own local UI.
 *
 * - Host check: blocks DNS-rebinding (evil.com resolving to 127.0.0.1 would otherwise be
 *   treated as same-origin by the browser and get full API access).
 * - Origin check: blocks other websites from opening /ws or calling the API from the
 *   user's browser (WebSockets are not covered by CORS; body-less POSTs skip preflight).
 * - Session token: every state-changing /api request and the /ws upgrade must carry a
 *   per-launch random token that only same-origin pages can read.
 */

export const API_TOKEN_HEADER = 'x-axon-token';
export const SESSION_TOKEN_PATH = '/api/session-token';

const DEFAULT_ALLOWED_HOSTNAMES = ['127.0.0.1', 'localhost', '[::1]', '::1'];
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface LocalSecurityOptions {
  /** Per-launch secret required on mutating /api requests and on /ws. */
  apiToken: string;
  /** Extra hostnames (no port) allowed in Host/Origin, e.g. a LAN name you trust. */
  extraAllowedHostnames?: string[];
}

export function createApiToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function parseAllowedHostnamesEnv(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

function hostnameFromHostHeader(host: string): string {
  const value = host.trim().toLowerCase();
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end > 0 ? value.slice(0, end + 1) : value;
  }
  const colon = value.lastIndexOf(':');
  return colon > 0 ? value.slice(0, colon) : value;
}

export function isAllowedHostHeader(host: string | undefined, allowed: Set<string>): boolean {
  if (!host) return false;
  return allowed.has(hostnameFromHostHeader(host));
}

export function isAllowedOrigin(origin: string | undefined, allowed: Set<string>): boolean {
  // Non-browser clients (curl, server-to-server) send no Origin; they still need the token.
  if (origin === undefined) return true;
  if (origin === 'null') return false;
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return allowed.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function tokensMatch(expected: string, provided: unknown): boolean {
  if (typeof provided !== 'string' || provided.length === 0) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function pathOf(req: FastifyRequest): string {
  const q = req.url.indexOf('?');
  return q >= 0 ? req.url.slice(0, q) : req.url;
}

function tokenFromQuery(req: FastifyRequest): string | undefined {
  const query = req.query as Record<string, unknown> | undefined;
  const value = query?.token;
  return typeof value === 'string' ? value : undefined;
}

function deny(req: FastifyRequest, reply: FastifyReply, code: number, error: string) {
  // A rejected WebSocket upgrade must close the raw socket itself; otherwise it stays open
  // (one leaked socket per attempt) and blocks server shutdown.
  if (req.headers.upgrade) {
    reply.hijack();
    const socket = req.raw.socket;
    socket.end(
      `HTTP/1.1 ${code} ${STATUS_CODES[code] ?? 'Error'}
Connection: close
Content-Length: 0

`
    );
    socket.destroySoon?.();
    return reply;
  }
  return reply.code(code).send({ error });
}

export function registerLocalSecurity(app: FastifyInstance, opts: LocalSecurityOptions): void {
  const allowed = new Set(
    [...DEFAULT_ALLOWED_HOSTNAMES, ...(opts.extraAllowedHostnames ?? [])].map((h) =>
      h.toLowerCase()
    )
  );

  app.addHook('onRequest', async (req, reply) => {
    if (!isAllowedHostHeader(req.headers.host, allowed)) {
      return deny(req, reply, 403, 'Forbidden host');
    }
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (!isAllowedOrigin(origin, allowed)) {
      return deny(req, reply, 403, 'Forbidden origin');
    }

    const urlPath = pathOf(req);

    if (urlPath === '/ws') {
      if (!tokensMatch(opts.apiToken, tokenFromQuery(req))) {
        return deny(req, reply, 401, 'Missing or invalid session token');
      }
      return;
    }

    if (urlPath.startsWith('/api/') && !SAFE_METHODS.has(req.method)) {
      if (!tokensMatch(opts.apiToken, req.headers[API_TOKEN_HEADER])) {
        return deny(req, reply, 401, 'Missing or invalid session token');
      }
    }
  });

  // Readable only by same-origin pages: no CORS headers are ever sent, and the Host check
  // above stops DNS-rebinding pages from becoming "same origin".
  app.get(SESSION_TOKEN_PATH, async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { token: opts.apiToken };
  });
}
