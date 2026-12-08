import { readFileSync } from 'node:fs';

export type AccessMode = 'readonly' | 'drafts';
export type TlsMode = 'implicit' | 'starttls';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export const READ_TOOLS = [
  'mail_list_folders',
  'mail_list_recent',
  'mail_search',
  'mail_read',
  'mail_count_unread',
] as const;
export const DRAFT_TOOLS = ['mail_create_draft', 'mail_reply_draft'] as const;
export const ALL_TOOLS = [...READ_TOOLS, ...DRAFT_TOOLS] as const;
export type ToolName = (typeof ALL_TOOLS)[number];

export interface Config {
  imap: {
    host: string;
    port: number;
    tlsMode: TlsMode;
    user: string;
    password: string;
    caFile: string | undefined;
    servername: string | undefined;
  };
  mail: {
    accessMode: AccessMode;
    /** Exact folder paths; `*` allows every listed folder. */
    allowedFolders: string[];
    draftsFolder: string | undefined;
    fromAddress: string | undefined;
    fromName: string | undefined;
    senderAliases: string[];
  };
  mcp: {
    authToken: string | undefined;
    allowedOrigins: string[];
    allowedHosts: string[];
    allowedTools: ToolName[];
  };
  limits: {
    defaultSearchResults: number;
    maxSearchResults: number;
    maxMessageBytes: number;
    maxMessageBodyLength: number;
    maxResponseBytes: number;
    maxConcurrentRequests: number;
    maxQueuedRequests: number;
    connectionTimeoutMs: number;
    requestTimeoutMs: number;
    maxDraftsPerHour: number;
    maxDraftBodyLength: number;
    maxDraftRecipients: number;
  };
  server: {
    transport: 'http' | 'stdio';
    host: string;
    port: number;
    logLevel: LogLevel;
  };
}

/** Thrown for invalid configuration. Messages name variables, never values. */
export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

type Env = Record<string, string | undefined>;

const MIN_TOKEN_LENGTH = 32;
// eslint-disable-next-line no-control-regex
const CONTROL_OR_WILDCARD = /[\u0000-\u001f\u007f*%]/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Builds the configuration from environment variables.
 *
 * Secrets (`IMAP_PASSWORD`, `MCP_AUTH_TOKEN`) can also be read from a file named
 * by `<NAME>_FILE` (Docker secrets). Setting both the variable and its `_FILE`
 * variant is an error, so there is no silent precedence.
 */
export function loadConfig(env: Env = process.env, argv: string[] = process.argv.slice(2)): Config {
  const problems: string[] = [];
  const str = (name: string): string | undefined => {
    const v = env[name];
    return v === undefined || v.trim() === '' ? undefined : v.trim();
  };
  const secret = (name: string): string | undefined => {
    const direct = env[name];
    const file = str(`${name}_FILE`);
    if (direct !== undefined && direct !== '' && file !== undefined) {
      problems.push(`${name} and ${name}_FILE are both set; set only one`);
      return undefined;
    }
    if (file !== undefined) {
      try {
        // Docker secrets and most editors add a trailing newline.
        const value = readFileSync(file, 'utf8').replace(/\r?\n$/, '');
        if (value === '') problems.push(`${name}_FILE points to an empty file`);
        return value === '' ? undefined : value;
      } catch {
        problems.push(`${name}_FILE cannot be read`);
        return undefined;
      }
    }
    return direct === '' ? undefined : direct;
  };
  const int = (name: string, def: number, min: number, max: number): number => {
    const raw = str(name);
    if (raw === undefined) return def;
    if (!/^\d+$/.test(raw)) {
      problems.push(`${name} must be an integer`);
      return def;
    }
    const n = Number(raw);
    if (n < min || n > max) {
      problems.push(`${name} must be between ${min} and ${max}`);
      return def;
    }
    return n;
  };
  const oneOf = <T extends string>(name: string, values: readonly T[], def: T): T => {
    const raw = str(name)?.toLowerCase();
    if (raw === undefined) return def;
    if (!(values as readonly string[]).includes(raw)) {
      problems.push(`${name} must be one of: ${values.join(', ')}`);
      return def;
    }
    return raw as T;
  };
  const list = (name: string): string[] | undefined => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '') return undefined;
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== '');
  };

  const transport: 'http' | 'stdio' = argv.includes('--stdio') ? 'stdio' : 'http';

  // IMAP connection
  const imapHost = str('IMAP_HOST');
  if (!imapHost) problems.push('IMAP_HOST is required');
  const tlsMode = oneOf<TlsMode>('IMAP_TLS_MODE', ['implicit', 'starttls'], 'implicit');
  const imapPort = int('IMAP_PORT', tlsMode === 'implicit' ? 993 : 143, 1, 65535);
  const imapUser = str('IMAP_USER');
  if (!imapUser) problems.push('IMAP_USER is required');
  const imapPassword = secret('IMAP_PASSWORD');
  if (!imapPassword) problems.push('IMAP_PASSWORD or IMAP_PASSWORD_FILE is required');
  const caFile = str('IMAP_TLS_CA_FILE');
  if (caFile !== undefined) {
    try {
      readFileSync(caFile);
    } catch {
      problems.push('IMAP_TLS_CA_FILE cannot be read');
    }
  }
  if (str('NODE_TLS_REJECT_UNAUTHORIZED') === '0') {
    problems.push(
      'NODE_TLS_REJECT_UNAUTHORIZED=0 is not supported; use IMAP_TLS_CA_FILE to trust a private CA',
    );
  }

  // Mail access
  const accessMode = oneOf<AccessMode>('MAIL_ACCESS_MODE', ['readonly', 'drafts'], 'readonly');
  const allowedFolders = list('IMAP_ALLOWED_FOLDERS') ?? ['INBOX'];
  if (allowedFolders.some((f) => f !== '*' && CONTROL_OR_WILDCARD.test(f))) {
    problems.push(
      'IMAP_ALLOWED_FOLDERS contains an invalid folder name (a wildcard is only allowed as a lone "*")',
    );
  }
  const fromAddress = str('MAIL_FROM_ADDRESS');
  const fromName = str('MAIL_FROM_NAME');
  const senderAliases = (list('MAIL_SENDER_ALIASES') ?? []).map((a) => a.toLowerCase());
  if (fromAddress !== undefined && !isPlainEmail(fromAddress)) {
    problems.push('MAIL_FROM_ADDRESS is not a valid email address');
  }
  if (fromName !== undefined && CONTROL.test(fromName)) {
    problems.push('MAIL_FROM_NAME contains control characters');
  }
  if (senderAliases.some((a) => !isPlainEmail(a))) {
    problems.push('MAIL_SENDER_ALIASES contains an invalid email address');
  }
  if (accessMode === 'drafts' && fromAddress === undefined) {
    problems.push('MAIL_FROM_ADDRESS is required when MAIL_ACCESS_MODE=drafts');
  }
  const draftsFolder = str('IMAP_DRAFTS_FOLDER');
  if (draftsFolder !== undefined && CONTROL_OR_WILDCARD.test(draftsFolder)) {
    problems.push('IMAP_DRAFTS_FOLDER contains invalid characters');
  } else if (draftsFolder !== undefined && /^[Ii][Nn][Bb][Oo][Xx]$/.test(draftsFolder)) {
    problems.push('IMAP_DRAFTS_FOLDER must not be INBOX');
  }

  // MCP access
  const authToken = secret('MCP_AUTH_TOKEN');
  if (transport === 'http') {
    if (!authToken) {
      problems.push('MCP_AUTH_TOKEN or MCP_AUTH_TOKEN_FILE is required for the HTTP transport');
    } else if (authToken.length < MIN_TOKEN_LENGTH) {
      problems.push(
        `MCP_AUTH_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters (e.g. openssl rand -hex 32)`,
      );
    } else if (!/^[\x21-\x7e]+$/.test(authToken)) {
      problems.push('MCP_AUTH_TOKEN must contain only printable ASCII characters without spaces');
    }
  }
  const allowedOrigins = list('MCP_ALLOWED_ORIGINS') ?? [];
  if (allowedOrigins.some((o) => canonicalOrigin(o) !== o.toLowerCase())) {
    problems.push(
      'MCP_ALLOWED_ORIGINS entries must be origins like https://app.example.com[:port], without path, query or trailing slash',
    );
  }
  const allowedHosts = (list('MCP_ALLOWED_HOSTS') ?? []).map((h) => h.toLowerCase());
  if (allowedHosts.includes('*') && allowedHosts.length > 1) {
    problems.push('MCP_ALLOWED_HOSTS: "*" must be the only entry');
  }
  const modeTools: readonly ToolName[] = accessMode === 'drafts' ? ALL_TOOLS : READ_TOOLS;
  let allowedTools: ToolName[] = [...modeTools];
  const toolList = list('MCP_ALLOWED_TOOLS');
  if (toolList !== undefined) {
    const known = ALL_TOOLS as readonly string[];
    const unknown = toolList.filter((t) => !known.includes(t));
    if (unknown.length > 0) {
      // Never echo the values: a misplaced secret must not reach the logs.
      problems.push(
        `MCP_ALLOWED_TOOLS contains ${unknown.length} unknown tool name(s); valid names: ${ALL_TOOLS.join(', ')}`,
      );
    }
    const notInMode = toolList.filter(
      (t) => known.includes(t) && !(modeTools as readonly string[]).includes(t),
    );
    if (notInMode.length > 0) {
      problems.push('MCP_ALLOWED_TOOLS lists draft tools, but MAIL_ACCESS_MODE is readonly');
    }
    allowedTools = modeTools.filter((t) => toolList.includes(t));
    if (allowedTools.length === 0 && unknown.length === 0 && notInMode.length === 0) {
      problems.push('MCP_ALLOWED_TOOLS leaves no tools enabled');
    }
  }

  // Limits
  const maxSearchResults = int('MAX_SEARCH_RESULTS', 100, 1, 1000);
  const defaultSearchResults = int('DEFAULT_SEARCH_RESULTS', Math.min(20, maxSearchResults), 1, 1000);
  if (defaultSearchResults > maxSearchResults) {
    problems.push('DEFAULT_SEARCH_RESULTS must not exceed MAX_SEARCH_RESULTS');
  }
  const limits = {
    defaultSearchResults,
    maxSearchResults,
    maxMessageBytes: int('MAX_MESSAGE_BYTES', 5 * 1024 * 1024, 64 * 1024, 100 * 1024 * 1024),
    maxMessageBodyLength: int('MAX_MESSAGE_BODY_LENGTH', 50_000, 1_000, 5_000_000),
    maxResponseBytes: int('MAX_RESPONSE_BYTES', 1024 * 1024, 64 * 1024, 50 * 1024 * 1024),
    maxConcurrentRequests: int('MAX_CONCURRENT_REQUESTS', 3, 1, 50),
    maxQueuedRequests: int('MAX_QUEUED_REQUESTS', 20, 0, 1000),
    connectionTimeoutMs: int('CONNECTION_TIMEOUT_MS', 10_000, 1_000, 120_000),
    requestTimeoutMs: int('REQUEST_TIMEOUT_MS', 30_000, 1_000, 600_000),
    maxDraftsPerHour: int('MAX_DRAFTS_PER_HOUR', 20, 1, 10_000),
    maxDraftBodyLength: int('MAX_DRAFT_BODY_LENGTH', 50_000, 1, 1_000_000),
    maxDraftRecipients: int('MAX_DRAFT_RECIPIENTS', 10, 1, 500),
  };

  const server = {
    transport,
    host: str('HOST') ?? '127.0.0.1',
    port: int('PORT', 3005, 1, 65535),
    logLevel: oneOf<LogLevel>('LOG_LEVEL', ['debug', 'info', 'warn', 'error'], 'info'),
  };

  if (problems.length > 0) throw new ConfigError(problems);

  return {
    imap: {
      host: imapHost!,
      port: imapPort,
      tlsMode,
      user: imapUser!,
      password: imapPassword!,
      caFile,
      servername: str('IMAP_TLS_SERVERNAME'),
    },
    mail: { accessMode, allowedFolders, draftsFolder, fromAddress, fromName, senderAliases },
    mcp: { authToken, allowedOrigins, allowedHosts, allowedTools },
    limits,
    server,
  };
}

/** Serialized origin of an http(s) URL, or null. Used to validate MCP_ALLOWED_ORIGINS. */
export function canonicalOrigin(value: string): string | null {
  try {
    const u = new URL(value);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin === value.toLowerCase() ? u.origin : null;
  } catch {
    return null;
  }
}

/**
 * Conservative check for a bare `local@domain` address: dot-atom ASCII local part,
 * Unicode (IDN) or punycode domain with at least two labels.
 */
export function isPlainEmail(value: string): boolean {
  if (value.length > 254) return false;
  const at = value.lastIndexOf('@');
  if (at < 1) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (
    local.length > 64 ||
    !/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/.test(local)
  ) {
    return false;
  }
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  return (
    labels.every((l) => /^[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u.test(l)) &&
    !/^\d+$/.test(labels.at(-1)!)
  );
}
