import type { LogLevel } from './config.js';

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * Fields that may appear in a log line. Anything else is dropped, so message
 * content, addresses, subjects, search terms and secrets cannot be logged by
 * accident through an unexpected field.
 */
const ALLOWED_FIELDS = new Set([
  'request_id',
  'account',
  'tool',
  'duration_ms',
  'status',
  'error_code',
  'result_count',
  'drafts_created',
  'http_status',
  'method',
  'path',
  'transport',
  'mode',
  'tools',
  'host',
  'port',
  'reason',
  'signal',
  'queue_length',
  'in_flight',
  'version',
]);

export type LogFields = Record<string, string | number | boolean | string[] | undefined>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}

/**
 * JSON-lines logger writing to stderr. stdout is never used, because the stdio
 * transport owns it.
 */
export function createLogger(
  level: LogLevel,
  write: (line: string) => void = (l) => process.stderr.write(l),
): Logger {
  const min = LEVELS[level];
  const log = (lvl: LogLevel, msg: string, fields?: LogFields) => {
    if (LEVELS[lvl] < min) return;
    const entry: Record<string, unknown> = { time: new Date().toISOString(), level: lvl, msg };
    if (fields) {
      for (const [k, v] of Object.entries(fields)) {
        if (v !== undefined && ALLOWED_FIELDS.has(k)) entry[k] = v;
      }
    }
    write(`${JSON.stringify(entry)}\n`);
  };
  return {
    debug: (m, f) => log('debug', m, f),
    info: (m, f) => log('info', m, f),
    warn: (m, f) => log('warn', m, f),
    error: (m, f) => log('error', m, f),
  };
}
