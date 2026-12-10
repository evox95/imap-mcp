import { isIP } from 'node:net';
import { describe, expect, it } from 'vitest';
import { App } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { mailboxFromHeaders } from '../../src/imap/mailbox.js';
import { createLogger } from '../../src/logger.js';

describe('request-mode DNS runs inside the request limits', () => {
  const config = loadConfig(
    {
      IMAP_CREDENTIALS_SOURCE: 'request',
      IMAP_ALLOWED_HOSTS: 'imap.example.com,93.184.216.34',
      MCP_AUTH_TOKEN: 'x'.repeat(40),
      MAX_CONCURRENT_REQUESTS: '1',
      MAX_QUEUED_REQUESTS: '0',
      REQUEST_TIMEOUT_MS: '1000',
    },
    [],
  );
  const headers = (host: string) => ({
    'x-imap-host': [host],
    'x-imap-user': ['u@example.com'],
    'x-imap-password': ['p'],
  });
  const byName = mailboxFromHeaders(config, headers('imap.example.com'));
  const byAddress = mailboxFromHeaders(config, headers('93.184.216.34'));
  let sessions = 0;
  // The resolver never answers, like a stalled DNS server; IP literals don't need it.
  const app = new App(
    config,
    createLogger('error', () => {}),
    async (_signal, _mailbox, fn) => {
      sessions++;
      return fn(undefined as never);
    },
    (_config, mailbox) =>
      isIP(mailbox.host) ? Promise.resolve({ ...mailbox, connectHost: mailbox.host }) : new Promise(() => {}),
  );

  it('times out a stalled lookup without keeping its request slot', async () => {
    await expect(app.withImap(byName, async () => 'never')).rejects.toMatchObject({ code: 'TIMEOUT' });
    await new Promise((r) => setTimeout(r, 20));
    expect(app.limiter.inFlight).toBe(0);
    // The slot is free again: a mailbox addressed by IP still works.
    await expect(app.withImap(byAddress, async () => 'ok')).resolves.toBe('ok');
    expect(sessions).toBe(1);
  });

  it('caps lookups that are still pending', async () => {
    // The earlier stalled lookup still counts; with MAX_CONCURRENT_REQUESTS=1 the cap is reached.
    await expect(app.withImap(byName, async () => 'never')).rejects.toMatchObject({ code: 'BUSY' });
  });
});
