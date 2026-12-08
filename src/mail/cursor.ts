import { createHash } from 'node:crypto';
import { ToolError } from '../errors.js';

/**
 * Pagination cursor. Results are ordered by UID, newest first; the cursor holds
 * the last UID returned, the folder's UIDVALIDITY and a hash of the query
 * (which includes the folder), so it can't be replayed against different data
 * and its length doesn't depend on the folder name.
 */
export interface Cursor {
  uidValidity: string;
  beforeUid: number;
  queryHash: string;
}

/** Hash of a query; callers include the resolved folder path in `query`. */
export function hashQuery(query: unknown): string {
  return createHash('sha256').update(JSON.stringify(query)).digest('hex').slice(0, 16);
}

export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify({ v: 1, u: c.uidValidity, b: c.beforeUid, q: c.queryHash })).toString(
    'base64url',
  );
}

export function decodeCursor(raw: string): Cursor {
  const invalid = () =>
    new ToolError('CURSOR_INVALID', 'The cursor is invalid. Start again without a cursor.');
  if (raw.length > 512 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw invalid();
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw invalid();
  const p = parsed as Record<string, unknown>;
  if (
    p.v !== 1 ||
    typeof p.u !== 'string' ||
    !/^\d{1,10}$/.test(p.u) ||
    typeof p.b !== 'number' ||
    !Number.isInteger(p.b) ||
    p.b < 1 ||
    typeof p.q !== 'string' ||
    !/^[0-9a-f]{16}$/.test(p.q)
  ) {
    throw invalid();
  }
  return { uidValidity: p.u, beforeUid: p.b, queryHash: p.q };
}

/** Throws unless the cursor belongs to this query (folder included) and UIDVALIDITY. */
export function checkCursor(c: Cursor, uidValidity: string, queryHash: string): void {
  if (c.queryHash !== queryHash) {
    throw new ToolError('CURSOR_INVALID', 'The cursor belongs to a different folder or query.');
  }
  if (c.uidValidity !== uidValidity) {
    throw new ToolError(
      'UIDVALIDITY_MISMATCH',
      'The folder was reset on the server (UIDVALIDITY changed). Start again without a cursor.',
    );
  }
}
