import { describe, expect, it } from 'vitest';
import { ToolError } from '../../src/errors.js';
import { checkCursor, decodeCursor, encodeCursor, hashQuery, type Cursor } from '../../src/mail/cursor.js';

const sample: Cursor = {
  uidValidity: '172345',
  beforeUid: 42,
  queryHash: hashQuery({ from: 'alice@example.com', unseen: true }),
};

const encodePayload = (payload: unknown): string =>
  Buffer.from(JSON.stringify(payload)).toString('base64url');

function expectToolErrorCode(action: () => unknown, code: string): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(ToolError);
    expect(error).toMatchObject({ code });
    return;
  }
  throw new Error(`Expected ToolError ${code}`);
}

describe('mail cursor', () => {
  it('round-trips an encoded cursor', () => {
    expect(decodeCursor(encodeCursor(sample))).toEqual(sample);
  });

  it.each([
    ['garbage', 'not a cursor'],
    ['oversized input', 'a'.repeat(513)],
    ['JSON null', encodePayload(null)],
    ['malformed query hash', encodePayload({ v: 1, u: '1', b: 1, q: 'q' })],
    ['wrong version', encodePayload({ v: 2, f: 'INBOX', u: '1', b: 1, q: 'q' })],
    ['negative beforeUid', encodePayload({ v: 1, f: 'INBOX', u: '1', b: -1, q: 'q' })],
    ['non-integer beforeUid', encodePayload({ v: 1, f: 'INBOX', u: '1', b: 1.5, q: 'q' })],
  ])('rejects %s with CURSOR_INVALID', (_name, value) => {
    expectToolErrorCode(() => decodeCursor(value), 'CURSOR_INVALID');
  });

  it('rejects a cursor belonging to another folder or query', () => {
    const otherFolder = hashQuery({ from: 'alice@example.com', unseen: true, folder: 'Archive' });
    expectToolErrorCode(() => checkCursor(sample, sample.uidValidity, otherFolder), 'CURSOR_INVALID');
  });

  it('reports a UIDVALIDITY mismatch separately', () => {
    expectToolErrorCode(() => checkCursor(sample, '999', sample.queryHash), 'UIDVALIDITY_MISMATCH');
  });

  it('keeps cursors short regardless of the folder name', () => {
    expect(encodeCursor(sample).length).toBeLessThan(120);
  });

  it('hashes the same query consistently and produces different hashes for different queries', () => {
    const query = { from: 'alice@example.com', unseen: true };
    expect(hashQuery(query)).toBe(hashQuery(query));
    expect(hashQuery(query)).not.toBe(hashQuery({ ...query, unseen: false }));
  });
});
