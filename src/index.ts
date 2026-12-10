#!/usr/bin/env node
import type { Server } from 'node:http';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { App } from './app.js';
import { ConfigError, loadConfig, type Config } from './config.js';
import { createHttpApp } from './http.js';
import { createLogger } from './logger.js';
import { createMcpServer } from './mcp/server.js';
import { VERSION } from './version.js';

const SHUTDOWN_GRACE_MS = 10_000;

function main(): void {
  let config: Config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(2);
    }
    throw err;
  }
  const logger = createLogger(config.server.logLevel);
  const app = new App(config, logger);
  const startInfo = {
    mode: config.mail.accessMode,
    tools: config.mcp.allowedTools,
    transport: config.server.transport,
  };

  // Set once the HTTP listener exists; read by the shutdown handler.
  const running: { http?: Server } = {};
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info('shutting down', { signal });
    running.http?.close();
    running.http?.closeIdleConnections();
    const force = setTimeout(() => process.exit(1), SHUTDOWN_GRACE_MS + 5_000);
    force.unref();
    void app.shutdown(SHUTDOWN_GRACE_MS).then(() => {
      logger.info('stopped');
      process.exit(0);
    });
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('unhandledRejection', () => logger.error('unhandled rejection'));

  if (config.server.transport === 'stdio') {
    // stdio always uses the configured mailbox (request mode is rejected at startup).
    const server = createMcpServer(app, 'stdio', app.configuredMailbox!);
    process.stdin.on('end', () => stop('stdin closed'));
    server
      .connect(new StdioServerTransport())
      .then(() => logger.info('imap-mcp started', { ...startInfo, version: VERSION }))
      .catch(() => {
        logger.error('stdio transport failed');
        process.exit(1);
      });
    return;
  }

  const http = createHttpApp(app);
  const httpServer = http.listen(config.server.port, config.server.host, () => {
    logger.info('imap-mcp started', {
      ...startInfo,
      host: config.server.host,
      port: config.server.port,
      version: VERSION,
    });
  });
  running.http = httpServer;
  httpServer.on('error', () => {
    logger.error('HTTP server failed to start', { host: config.server.host, port: config.server.port });
    process.exit(1);
  });
  // Bound slow clients; tool calls themselves are bounded by REQUEST_TIMEOUT_MS.
  httpServer.requestTimeout = config.limits.requestTimeoutMs + 30_000;
  httpServer.headersTimeout = 20_000;
}

main();
