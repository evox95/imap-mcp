import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigError, isPlainEmail, loadConfig } from '../../src/config.js';

const validEnv = (): Record<string, string> => ({
  IMAP_HOST: 'imap.example.com',
  IMAP_USER: 'user@example.com',
  IMAP_PASSWORD: 'imap-secret-value',
  MCP_AUTH_TOKEN: 'a'.repeat(32),
});

let tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

function secretFile(name: string, value: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'imap-mcp-config-'));
  tempDirs.push(dir);
  const file = join(dir, name);
  writeFileSync(file, value);
  return file;
}

function configError(env: Record<string, string>, argv: string[] = []): ConfigError {
  try {
    loadConfig(env, argv);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error as ConfigError;
  }
  throw new Error('Expected loadConfig to throw ConfigError');
}

describe('loadConfig', () => {
  it('lists every missing required variable', () => {
    const error = configError({});
    for (const name of ['IMAP_HOST', 'IMAP_USER', 'IMAP_PASSWORD', 'MCP_AUTH_TOKEN']) {
      expect(error.message).toContain(name);
    }
  });

  it('does not expose supplied secrets in an error message', () => {
    const env: Record<string, string> = {
      ...validEnv(),
      IMAP_PASSWORD: 'password-sensitive',
      MCP_AUTH_TOKEN: 'token-sensitive',
    };
    delete env.IMAP_HOST;
    delete env.IMAP_USER;
    const error = configError(env);
    expect(error.message).toContain('IMAP_HOST');
    expect(error.message).toContain('IMAP_USER');
    expect(error.message).not.toContain('password-sensitive');
    expect(error.message).not.toContain('token-sensitive');
  });

  it('does not require an auth token for stdio transport', () => {
    const env = validEnv();
    delete env.MCP_AUTH_TOKEN;
    const config = loadConfig(env, ['--stdio']);
    expect(config.server.transport).toBe('stdio');
    expect(config.mcp.authToken).toBeUndefined();
  });

  it.each([
    ['short token', 'x'.repeat(31)],
    ['token containing a space', `${'x'.repeat(31)} y`],
  ])('rejects a %s', (_label, token) => {
    const error = configError({ ...validEnv(), MCP_AUTH_TOKEN: token });
    expect(error.message).toContain('MCP_AUTH_TOKEN');
  });

  it('reads password and token from secret files and strips one trailing newline', () => {
    const passwordFile = secretFile('password', 'file-password\n');
    const tokenFile = secretFile('token', `${'t'.repeat(32)}\r\n`);
    const env = validEnv();
    delete env.IMAP_PASSWORD;
    delete env.MCP_AUTH_TOKEN;
    const config = loadConfig({ ...env, IMAP_PASSWORD_FILE: passwordFile, MCP_AUTH_TOKEN_FILE: tokenFile });
    expect(config.imap.password).toBe('file-password');
    expect(config.mcp.authToken).toBe('t'.repeat(32));
  });

  it('rejects setting a secret and its file variable together', () => {
    const env = validEnv();
    env.IMAP_PASSWORD_FILE = secretFile('password', 'also secret');
    env.MCP_AUTH_TOKEN_FILE = secretFile('token', 't'.repeat(32));
    const message = configError(env).message;
    expect(message).toContain('IMAP_PASSWORD and IMAP_PASSWORD_FILE');
    expect(message).toContain('MCP_AUTH_TOKEN and MCP_AUTH_TOKEN_FILE');
  });

  it('rejects an unreadable secret file', () => {
    const env = validEnv();
    delete env.MCP_AUTH_TOKEN;
    env.MCP_AUTH_TOKEN_FILE = join(tmpdir(), `missing-imap-mcp-${process.pid}`);
    expect(configError(env).message).toContain('MCP_AUTH_TOKEN_FILE cannot be read');
  });

  it('uses the documented defaults and TLS-dependent IMAP ports', () => {
    const config = loadConfig(validEnv());
    expect(config.server).toMatchObject({ host: '127.0.0.1', port: 3005 });
    expect(config.mail).toMatchObject({ accessMode: 'readonly', allowedFolders: ['INBOX'] });
    expect(config.imap).toMatchObject({ tlsMode: 'implicit', port: 993 });
    expect(config.limits).toEqual({
      defaultSearchResults: 20,
      maxSearchResults: 100,
      maxMessageBytes: 5 * 1024 * 1024,
      maxMessageBodyLength: 50_000,
      maxResponseBytes: 1024 * 1024,
      maxConcurrentRequests: 3,
      maxQueuedRequests: 20,
      connectionTimeoutMs: 10_000,
      requestTimeoutMs: 30_000,
      maxDraftsPerHour: 20,
      maxDraftBodyLength: 50_000,
      maxDraftRecipients: 10,
    });
    expect(loadConfig({ ...validEnv(), IMAP_TLS_MODE: 'starttls' }).imap.port).toBe(143);
  });

  it('requires a From address in drafts mode and forbids INBOX as the drafts folder', () => {
    expect(configError({ ...validEnv(), MAIL_ACCESS_MODE: 'drafts' }).message).toContain(
      'MAIL_FROM_ADDRESS is required',
    );
    expect(configError({ ...validEnv(), IMAP_DRAFTS_FOLDER: 'INBOX' }).message).toContain(
      'IMAP_DRAFTS_FOLDER must not be INBOX',
    );
  });

  it('narrows the allowed tool list and rejects unknown or mode-incompatible tools', () => {
    const narrowed = loadConfig({ ...validEnv(), MCP_ALLOWED_TOOLS: 'mail_read,mail_search' });
    expect(narrowed.mcp.allowedTools).toEqual(['mail_search', 'mail_read']);
    const unknown = configError({ ...validEnv(), MCP_ALLOWED_TOOLS: 'mail_read,unknown_tool' }).message;
    expect(unknown).toContain('1 unknown tool name(s)');
    expect(unknown).not.toContain('unknown_tool');
    expect(configError({ ...validEnv(), MCP_ALLOWED_TOOLS: 'mail_create_draft' }).message).toContain(
      'draft tools',
    );
  });

  it('rejects disabling TLS certificate verification', () => {
    expect(configError({ ...validEnv(), NODE_TLS_REJECT_UNAUTHORIZED: '0' }).message).toContain(
      'NODE_TLS_REJECT_UNAUTHORIZED=0',
    );
  });

  it('only accepts a wildcard as the complete allowed-folder entry', () => {
    expect(configError({ ...validEnv(), IMAP_ALLOWED_FOLDERS: 'INBOX,Arch*' }).message).toContain(
      'invalid folder name',
    );
    expect(loadConfig({ ...validEnv(), IMAP_ALLOWED_FOLDERS: '*' }).mail.allowedFolders).toEqual(['*']);
  });

  it('validates search limits as integers and keeps the default within the maximum', () => {
    expect(
      configError({ ...validEnv(), MAX_SEARCH_RESULTS: '10', DEFAULT_SEARCH_RESULTS: '11' }).message,
    ).toContain('must not exceed');
    expect(configError({ ...validEnv(), MAX_SEARCH_RESULTS: '2.5' }).message).toContain(
      'MAX_SEARCH_RESULTS must be an integer',
    );
  });
});

describe('isPlainEmail', () => {
  it.each([
    'user@example.com',
    'first.last+tag@example.com',
    'user@przykład.pl',
    'user@пример.pl',
    'user@xn--e1afmkfd.pl',
  ])('accepts %s', (value) => expect(isPlainEmail(value)).toBe(true));

  it.each([
    'missing-at.example.com',
    'a@@example.com',
    '.user@example.com',
    'user.@example.com',
    'first..last@example.com',
    'user@localhost',
    'user@example.123',
    'user@example.com\r\nBcc: other@example.com',
    `${'a'.repeat(245)}@example.com`,
    'ż@example.com',
  ])('rejects %s', (value) => expect(isPlainEmail(value)).toBe(false));

  it('validates MCP_ALLOWED_ORIGINS as canonical origins', () => {
    const base = {
      IMAP_HOST: 'imap.example.com',
      IMAP_USER: 'u@example.com',
      IMAP_PASSWORD: 'p',
      MCP_AUTH_TOKEN: 'x'.repeat(40),
    };
    expect(() => loadConfig({ ...base, MCP_ALLOWED_ORIGINS: 'https://app.example.com' }, [])).not.toThrow();
    for (const bad of [
      'https://app.example.com/',
      'https://app.example.com?x=1',
      'https://a#b',
      'ftp://x.example.com',
      'app.example.com',
    ]) {
      expect(() => loadConfig({ ...base, MCP_ALLOWED_ORIGINS: bad }, [])).toThrow(/MCP_ALLOWED_ORIGINS/);
    }
  });

  it('does not echo arbitrary values from MCP_ALLOWED_TOOLS', () => {
    try {
      loadConfig(
        {
          IMAP_HOST: 'h.example.com',
          IMAP_USER: 'u',
          IMAP_PASSWORD: 'p',
          MCP_AUTH_TOKEN: 'x'.repeat(40),
          MCP_ALLOWED_TOOLS: 'S3cr3t-Value!',
        },
        [],
      );
      throw new Error('expected failure');
    } catch (e) {
      expect(String(e)).not.toContain('S3cr3t-Value!');
      expect(String(e)).toContain('MCP_ALLOWED_TOOLS');
    }
  });

  it('treats only the ASCII spelling as INBOX for IMAP_DRAFTS_FOLDER', () => {
    const base = {
      IMAP_HOST: 'h.example.com',
      IMAP_USER: 'u',
      IMAP_PASSWORD: 'p',
      MCP_AUTH_TOKEN: 'x'.repeat(40),
      MAIL_ACCESS_MODE: 'drafts',
      MAIL_FROM_ADDRESS: 'a@example.com',
    };
    expect(() => loadConfig({ ...base, IMAP_DRAFTS_FOLDER: 'inbox' }, [])).toThrow(/must not be INBOX/);
    expect(() => loadConfig({ ...base, IMAP_DRAFTS_FOLDER: 'ınbox' }, [])).not.toThrow();
  });
});
