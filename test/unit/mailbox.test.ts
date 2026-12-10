import { describe, expect, it } from 'vitest';
import { loadConfig, type Config } from '../../src/config.js';
import { ToolError } from '../../src/errors.js';
import {
  hostAllowed,
  isPrivateAddress,
  mailboxFromConfig,
  mailboxFromHeaders,
  MailboxHeaderError,
  resolveMailbox,
  type Resolver,
} from '../../src/imap/mailbox.js';

const requestConfig = (extra: Record<string, string> = {}): Config =>
  loadConfig(
    {
      IMAP_CREDENTIALS_SOURCE: 'request',
      IMAP_ALLOWED_HOSTS: 'imap.example.com,*.hosting.example',
      MCP_AUTH_TOKEN: 'x'.repeat(40),
      MAIL_ACCESS_MODE: 'drafts',
      ...extra,
    },
    [],
  );

type HeaderInput = Record<string, string | string[]>;
const base: HeaderInput = {
  'x-imap-host': 'imap.example.com',
  'x-imap-user': 'jan@firma.example',
  'x-imap-password': 's3cret!',
};
const withoutPassword = (): HeaderInput => {
  const h = { ...base };
  delete h['x-imap-password'];
  return h;
};
const publicResolver: Resolver = async () => ['93.184.216.34'];

/** headersDistinct shape: every header as an array of values. */
const distinct = (h: HeaderInput) =>
  Object.fromEntries(Object.entries(h).map(([k, v]) => [k, Array.isArray(v) ? v : [v]]));
const parse = (config: Config, h: HeaderInput) => mailboxFromHeaders(config, distinct(h));
const resolved = (config: Config, h: HeaderInput, resolve: Resolver = publicResolver) =>
  resolveMailbox(config, parse(config, h), resolve);

function rejects(headers: HeaderInput, status: number, config = requestConfig()): void {
  let err: unknown;
  try {
    parse(config, headers);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(MailboxHeaderError);
  expect((err as MailboxHeaderError).status).toBe(status);
  // Errors name headers, never their values.
  for (const v of Object.values(headers).flat()) {
    if (v.length > 3) expect((err as Error).message).not.toContain(v);
  }
}

async function resolveRejects(code: string, resolve: Resolver, config = requestConfig()): Promise<void> {
  const err = await resolved(config, base, resolve).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ToolError);
  expect((err as ToolError).code).toBe(code);
}

describe('host allowlist', () => {
  it('matches exact names and *.domain subdomains only', () => {
    const p = ['imap.example.com', '*.hosting.example'];
    expect(hostAllowed('imap.example.com', p)).toBe(true);
    expect(hostAllowed('mail.hosting.example', p)).toBe(true);
    expect(hostAllowed('a.b.hosting.example', p)).toBe(true);
    expect(hostAllowed('hosting.example', p)).toBe(false);
    expect(hostAllowed('evilhosting.example', p)).toBe(false);
    expect(hostAllowed('imap.example.com.evil.test', p)).toBe(false);
    expect(hostAllowed('other.example.com', p)).toBe(false);
  });
});

describe('address classification', () => {
  it('flags private, local, documentation and translation addresses', () => {
    for (const a of [
      '127.0.0.1',
      '10.1.2.3',
      '172.20.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '203.0.113.10',
      '::1',
      'fd00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      '::ffff:7f00:1',
      '0:0:0:0:0:ffff:a00:1',
      '2001:db8::1',
      '2002:a00:1::1',
      '2001::1',
      '64:ff9b::a00:1',
      '64:ff9b:1::a00:1',
      '3fff::1',
      '100:0:0:1::1',
      'fec0::1',
      '4000::1',
      '2001:100::1',
    ]) {
      expect(isPrivateAddress(a), a).toBe(true);
    }
    for (const a of [
      '93.184.216.34',
      '8.8.8.8',
      '2001:4860:4860::8888',
      '2a00:1450:4001::1',
      '::ffff:8.8.8.8',
      '::ffff:808:808',
      '0:0:0:0:0:ffff:8.8.8.8',
    ]) {
      expect(isPrivateAddress(a), a).toBe(false);
    }
  });
});

describe('mailbox from request headers', () => {
  it('parses without DNS, then resolves to a checked address with the host name for TLS', async () => {
    const parsed = parse(requestConfig(), { ...base, 'x-mail-from-name': 'Jan Kowalski' });
    expect(parsed.connectHost).toBeNull();
    const m = await resolveMailbox(requestConfig(), parsed, publicResolver);
    expect(m).toMatchObject({
      host: 'imap.example.com',
      connectHost: '93.184.216.34',
      servername: 'imap.example.com',
      port: 993,
      tlsMode: 'implicit',
      user: 'jan@firma.example',
      password: 's3cret!',
      from: { name: 'Jan Kowalski', address: 'jan@firma.example' },
    });
    expect(m.self.has('jan@firma.example')).toBe(true);
    expect(m.id).toMatch(/^[0-9a-f]{16}$/);
  });

  it('normalizes the host name and accepts allowed ports and STARTTLS', () => {
    const m = parse(requestConfig(), {
      ...base,
      'x-imap-host': 'MAIL.Hosting.Example.',
      'x-imap-tls-mode': 'starttls',
    });
    expect(m).toMatchObject({ host: 'mail.hosting.example', port: 143, tlsMode: 'starttls' });
  });

  it('decodes a canonical base64 password with non-ASCII characters', () => {
    const pw = 'Zażółć-1!';
    const m = parse(requestConfig(), {
      ...withoutPassword(),
      'x-imap-password-base64': Buffer.from(pw).toString('base64'),
    });
    expect(m.password).toBe(pw);
  });

  it('keeps a leading U+FEFF that is part of the password', () => {
    const pw = '\ufeffpw';
    const m = parse(requestConfig(), {
      ...withoutPassword(),
      'x-imap-password-base64': Buffer.from(pw).toString('base64'),
    });
    expect(m.password).toBe(pw);
  });

  it('has no sender when the login is not an email address', () => {
    expect(parse(requestConfig(), { ...base, 'x-imap-user': 'jan' }).from).toBeNull();
  });

  it('uses ids that are stable per mailbox and differ between mailboxes', () => {
    const a = parse(requestConfig(), base).id;
    expect(parse(requestConfig(), base).id).toBe(a);
    expect(parse(requestConfig(), { ...base, 'x-imap-user': 'ewa@firma.example' }).id).not.toBe(a);
  });

  it('rejects repeated headers, non-canonical base64 and invalid UTF-8', () => {
    rejects({ ...base, 'x-imap-user': ['a@firma.example', 'b@firma.example'] }, 400);
    rejects({ ...base, 'x-imap-password': ['one', 'two'] }, 400);
    rejects({ ...withoutPassword(), 'x-imap-password-base64': 'c2VjcmV0=' }, 400);
    rejects({ ...withoutPassword(), 'x-imap-password-base64': 'c2VjcmV0X' }, 400);
    rejects(
      { ...withoutPassword(), 'x-imap-password-base64': Buffer.from([0xff, 0xfe, 0x41]).toString('base64') },
      400,
    );
  });

  it('rejects missing and malformed headers with 400', () => {
    rejects({ 'x-imap-user': 'u', 'x-imap-password': 'p' }, 400);
    rejects({ 'x-imap-host': 'imap.example.com', 'x-imap-password': 'p' }, 400);
    rejects({ 'x-imap-host': 'imap.example.com', 'x-imap-user': 'u' }, 400);
    rejects({ ...base, 'x-imap-password-base64': 'c2VjcmV0' }, 400);
    rejects({ ...base, 'x-imap-port': 'abc' }, 400);
    rejects({ ...base, 'x-imap-tls-mode': 'none' }, 400);
    rejects({ ...base, 'x-imap-drafts-folder': 'Inbox' }, 400);
    rejects({ ...base, 'x-imap-drafts-folder': 'Dra*' }, 400);
    rejects({ ...base, 'x-mail-from-name': 'Evil <x@y>' }, 400);
    rejects({ ...base, 'x-imap-user': 'a\u0007b' }, 400);
  });

  it('rejects hosts and ports outside the allowlists with 403', () => {
    rejects({ ...base, 'x-imap-host': 'internal.corp.example' }, 403);
    rejects({ ...base, 'x-imap-host': '10.0.0.5' }, 403);
    rejects({ ...base, 'x-imap-port': '25' }, 403);
  });

  it('refuses names that resolve to private addresses unless allowed', async () => {
    await resolveRejects('IMAP_HOST_NOT_ALLOWED', async () => ['127.0.0.1']);
    // A mixed answer is refused too: one private address is enough.
    await resolveRejects('IMAP_HOST_NOT_ALLOWED', async () => ['93.184.216.34', '10.0.0.1']);
    await resolveRejects('IMAP_HOST_NOT_ALLOWED', async () => ['2002:a00:1::1']);
    const m = await resolved(requestConfig({ IMAP_ALLOW_PRIVATE_ADDRESSES: 'true' }), base, async () => [
      '127.0.0.1',
    ]);
    expect(m.connectHost).toBe('127.0.0.1');
  });

  it('reports unresolvable hosts as IMAP_UNAVAILABLE', async () => {
    await resolveRejects('IMAP_UNAVAILABLE', async () => {
      throw new Error('ENOTFOUND');
    });
  });
});

describe('configuration', () => {
  const env = { IMAP_CREDENTIALS_SOURCE: 'request', MCP_AUTH_TOKEN: 'x'.repeat(40) };

  it('requires IMAP_ALLOWED_HOSTS in request mode and rejects a lone "*"', () => {
    expect(() => loadConfig(env, [])).toThrow(/IMAP_ALLOWED_HOSTS is required/);
    expect(() => loadConfig({ ...env, IMAP_ALLOWED_HOSTS: '*' }, [])).toThrow(/IMAP_ALLOWED_HOSTS entries/);
    expect(() => loadConfig({ ...env, IMAP_ALLOWED_HOSTS: '*.example.com' }, [])).not.toThrow();
  });

  it('rejects config-mode settings and --stdio in request mode', () => {
    const req = { ...env, IMAP_ALLOWED_HOSTS: 'imap.example.com' };
    expect(() => loadConfig({ ...req, IMAP_HOST: 'imap.example.com' }, [])).toThrow(/IMAP_HOST is not used/);
    expect(() => loadConfig({ ...req, IMAP_PASSWORD: 'p' }, [])).toThrow(/IMAP_PASSWORD is not used/);
    expect(() => loadConfig({ ...req, IMAP_PORT: '995' }, [])).toThrow(/IMAP_PORT is not used/);
    expect(() => loadConfig({ ...req, IMAP_TLS_SERVERNAME: 'x.example' }, [])).toThrow(
      /IMAP_TLS_SERVERNAME is not used/,
    );
    expect(() => loadConfig(req, ['--stdio'])).toThrow(/not available with --stdio/);
  });

  it('rejects request-mode settings in config mode', () => {
    expect(() =>
      loadConfig(
        {
          IMAP_HOST: 'h.example.com',
          IMAP_USER: 'u',
          IMAP_PASSWORD: 'p',
          MCP_AUTH_TOKEN: 'x'.repeat(40),
          IMAP_ALLOWED_HOSTS: 'h.example.com',
        },
        [],
      ),
    ).toThrow(/applies only when IMAP_CREDENTIALS_SOURCE=request/);
  });

  it('keeps the configured mailbox and its TLS server name exactly as configured', () => {
    const cfg = {
      IMAP_HOST: 'imap.example.com',
      IMAP_USER: 'u@example.com',
      IMAP_PASSWORD: 'p',
      MCP_AUTH_TOKEN: 'x'.repeat(40),
    };
    expect(mailboxFromConfig(loadConfig(cfg, []))).toMatchObject({
      host: 'imap.example.com',
      connectHost: 'imap.example.com',
      servername: undefined,
      port: 993,
      user: 'u@example.com',
    });
    expect(
      mailboxFromConfig(loadConfig({ ...cfg, IMAP_HOST: '192.0.2.7', IMAP_TLS_SERVERNAME: '192.0.2.7' }, [])),
    ).toMatchObject({ connectHost: '192.0.2.7', servername: '192.0.2.7' });
  });
});
