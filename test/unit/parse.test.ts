import { describe, expect, it } from 'vitest';
import { messageIds, parseMessage, truncateText } from '../../src/mail/parse.js';

describe('parseMessage', () => {
  it('parses a plain-text message', async () => {
    const parsed = await parseMessage(
      Buffer.from(
        'From: sender@example.com\r\nSubject: Hello\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHello world.',
      ),
    );
    expect(parsed.subject).toBe('Hello');
    expect(parsed.from).toEqual([{ name: null, address: 'sender@example.com' }]);
    expect(parsed.text).toBe('Hello world.\n');
    expect(parsed.errors).toEqual([]);
  });

  it('derives readable text from an HTML-only message', async () => {
    const parsed = await parseMessage(
      Buffer.from(
        'From: sender@example.com\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Hello <b>HTML</b></p>',
      ),
    );
    expect(parsed.text).toBe('Hello HTML');
  });

  it('prefers text/plain in multipart/alternative', async () => {
    const raw = [
      'MIME-Version: 1.0',
      'Content-Type: multipart/alternative; boundary="choice"',
      '',
      '--choice',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Plain version',
      '--choice',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>HTML version</p>',
      '--choice--',
      '',
    ].join('\r\n');
    expect((await parseMessage(Buffer.from(raw))).text).toBe('Plain version');
  });

  it('returns attachment metadata but no attachment content', async () => {
    const raw = [
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="parts"',
      '',
      '--parts',
      'Content-Type: text/plain',
      '',
      'Body',
      '--parts',
      'Content-Type: application/octet-stream; name="note.bin"',
      'Content-Disposition: attachment; filename="note.bin"',
      'Content-Transfer-Encoding: base64',
      '',
      'aGk=',
      '--parts--',
      '',
    ].join('\r\n');
    const parsed = await parseMessage(Buffer.from(raw));
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]).toMatchObject({
      filename: 'note.bin',
      mime_type: 'application/octet-stream',
      size: 2,
    });
    expect(parsed.attachments[0]).not.toHaveProperty('content');
  });

  it('returns a parse failure result instead of throwing on broken input', async () => {
    await expect(parseMessage(Buffer.alloc(512 * 1024 + 1, 0x61))).resolves.toMatchObject({
      text: '',
      attachments: [],
      errors: [expect.stringContaining('could not be parsed')],
    });
  });

  it('removes control characters from returned body text', async () => {
    const parsed = await parseMessage(Buffer.from('Content-Type: text/plain\r\n\r\nleft\x01middle\x7fright'));
    expect(parsed.text).toBe('leftmiddleright\n');
    // eslint-disable-next-line no-control-regex
    expect(parsed.text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/);
  });
});

describe('messageIds', () => {
  it('extracts angle-bracketed IDs and caps the result at 100', () => {
    const input = Array.from({ length: 105 }, (_, index) => `<id-${index}@example.com>`).join(' ');
    const result = messageIds(input);
    expect(result).toHaveLength(100);
    expect(result[0]).toBe('<id-0@example.com>');
    expect(result.at(-1)).toBe('<id-99@example.com>');
  });
});

describe('truncateText', () => {
  it('does not split a surrogate pair at the truncation boundary', () => {
    expect(truncateText('a😀b', 2)).toEqual({ text: 'a', truncated: true });
  });
});
