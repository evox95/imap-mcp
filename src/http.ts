import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  hostHeaderValidation,
  localhostHostValidation,
} from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import type { App } from './app.js';
import { mailboxFromHeaders, MailboxHeaderError, type Mailbox } from './imap/mailbox.js';
import { createMcpServer } from './mcp/server.js';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
/** JSON-RPC body limit. Draft bodies are the largest legitimate payload. */
const MAX_BODY = '2mb';

function jsonRpcError(res: Response, status: number, code: number, message: string): void {
  res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: null });
}

/** Constant-time bearer token check; both sides are hashed so lengths never leak. */
export function bearerAuth(token: string): RequestHandler {
  const expected = createHash('sha256').update(token).digest();
  return (req, res, next) => {
    const header = req.headers.authorization;
    const match = typeof header === 'string' ? /^Bearer ([\x21-\x7e]+)$/i.exec(header) : null;
    const given = createHash('sha256')
      .update(match ? match[1]! : '')
      .digest();
    if (!match || !timingSafeEqual(given, expected)) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="imap-mcp"');
      jsonRpcError(res, 401, -32001, 'Unauthorized');
      return;
    }
    next();
  };
}

/**
 * Origin validation required by the MCP Streamable HTTP transport: a request
 * carrying an Origin header that is not explicitly allowed is rejected with 403.
 * Requests without Origin (non-browser clients) pass.
 */
export function originValidation(allowed: string[]): RequestHandler {
  const set = new Set(allowed.map((o) => o.toLowerCase()));
  return (req, res, next) => {
    const origin = req.headers.origin;
    if (origin !== undefined && !set.has(origin.toLowerCase())) {
      jsonRpcError(res, 403, -32000, 'Forbidden origin');
      return;
    }
    next();
  };
}

export function createHttpApp(app: App): express.Express {
  const { config, logger } = app;
  const http = express();
  http.disable('x-powered-by');
  http.set('trust proxy', false);

  http.use((req: Request, res: Response, next: NextFunction) => {
    const requestId = randomUUID();
    res.locals.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const started = Date.now();
    res.on('finish', () => {
      // Only the route path is logged; query strings never are.
      logger.debug('http request', {
        request_id: requestId,
        method: req.method,
        path: req.path === '/mcp' || req.path === '/health' || req.path === '/ready' ? req.path : 'other',
        http_status: res.statusCode,
        duration_ms: Date.now() - started,
      });
    });
    next();
  });

  // Liveness: process is up. No configuration or mailbox details.
  http.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Readiness: the mailbox accepts the configured login (cached for 30 s).
  http.get('/ready', async (_req, res) => {
    const ok = await app.ready();
    res.status(ok ? 200 : 503).json({ status: ok ? 'ready' : 'not_ready' });
  });

  const guards: RequestHandler[] = [];
  const hosts = config.mcp.allowedHosts;
  if (hosts.includes('*')) {
    // Explicitly disabled by the administrator (for example behind a proxy that rewrites Host).
  } else if (hosts.length > 0) {
    guards.push(hostHeaderValidation(hosts));
  } else {
    // Fail closed: without an allowlist only loopback Host names are accepted,
    // also when listening on all interfaces.
    guards.push(localhostHostValidation());
    if (!LOOPBACK.has(config.server.host)) {
      logger.warn('MCP_ALLOWED_HOSTS is not set; /mcp accepts only localhost Host headers', {
        host: config.server.host,
      });
    }
  }
  guards.push(originValidation(config.mcp.allowedOrigins));
  guards.push(bearerAuth(config.mcp.authToken!));

  http.post('/mcp', ...guards, express.json({ limit: MAX_BODY }), async (req: Request, res: Response) => {
    if (app.isShuttingDown) {
      jsonRpcError(res, 503, -32000, 'Server is shutting down');
      return;
    }
    const requestId = res.locals.requestId as string;
    let mailbox: Mailbox;
    if (app.configuredMailbox) {
      mailbox = app.configuredMailbox;
    } else {
      try {
        // Header checks only; DNS happens later inside the request limits.
        mailbox = mailboxFromHeaders(config, req.headersDistinct);
      } catch (err) {
        if (!(err instanceof MailboxHeaderError)) throw err;
        logger.warn('mailbox headers rejected', { request_id: requestId, http_status: err.status });
        jsonRpcError(res, err.status, -32000, err.message);
        return;
      }
    }
    const server = createMcpServer(app, requestId, mailbox);
    // Stateless: a new transport per request, no session IDs, JSON responses.
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      logger.error('mcp request failed', { request_id: requestId });
      if (!res.headersSent) jsonRpcError(res, 500, -32603, 'Internal server error');
    }
  });

  // No server-initiated stream and no sessions: GET and DELETE are not supported.
  http.all('/mcp', ...guards, (_req, res) => {
    res.setHeader('Allow', 'POST');
    jsonRpcError(res, 405, -32000, 'Method not allowed');
  });

  http.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  // Body parser errors (invalid JSON, too large) and anything unexpected.
  http.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const e = err as { type?: string; status?: number };
    if (res.headersSent) return;
    if (e.type === 'entity.too.large') return jsonRpcError(res, 413, -32600, 'Request body too large');
    if (e.type === 'entity.parse.failed') return jsonRpcError(res, 400, -32700, 'Parse error');
    if (e.status === 403) return jsonRpcError(res, 403, -32000, 'Forbidden');
    logger.error('http error', { request_id: res.locals.requestId as string });
    jsonRpcError(res, 500, -32603, 'Internal server error');
  });

  return http;
}
