import { describe, expect, it } from 'vitest';
import { createLogger } from '../../src/logger.js';

describe('createLogger', () => {
  it('writes one JSON line with the selected level and allowlisted fields only', () => {
    const lines: string[] = [];
    const logger = createLogger('info', (line) => lines.push(line));
    logger.info('request complete', {
      request_id: 'req-1',
      tool: 'mail_read',
      status: 'ok',
      duration_ms: 12,
      error_code: 'NONE',
      subject: 'private subject',
      email: 'person@example.com',
      password: 'secret',
      authorization: 'Bearer secret',
      body: 'private message body',
    });

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/\n$/);
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(entry).toMatchObject({
      level: 'info',
      msg: 'request complete',
      request_id: 'req-1',
      tool: 'mail_read',
      status: 'ok',
      duration_ms: 12,
      error_code: 'NONE',
    });
    for (const field of ['subject', 'email', 'password', 'authorization', 'body']) {
      expect(entry).not.toHaveProperty(field);
      expect(lines[0]).not.toContain(
        field === 'email'
          ? 'person@example.com'
          : field === 'body'
            ? 'private message body'
            : field === 'subject'
              ? 'private subject'
              : field === 'password'
                ? 'secret'
                : 'Bearer',
      );
    }
  });

  it('filters messages below the configured level', () => {
    const lines: string[] = [];
    const logger = createLogger('warn', (line) => lines.push(line));
    logger.debug('debug');
    logger.info('info');
    logger.warn('warning');
    logger.error('error');
    expect(lines.map((line) => (JSON.parse(line) as { level: string }).level)).toEqual(['warn', 'error']);
  });
});
