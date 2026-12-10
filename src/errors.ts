export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'FOLDER_NOT_ALLOWED'
  | 'FOLDER_NOT_FOUND'
  | 'MESSAGE_NOT_FOUND'
  | 'UIDVALIDITY_MISMATCH'
  | 'CURSOR_INVALID'
  | 'DRAFTS_FOLDER_UNAVAILABLE'
  | 'DRAFTS_DISABLED'
  | 'RATE_LIMITED'
  | 'BUSY'
  | 'TIMEOUT'
  | 'IMAP_AUTH_FAILED'
  | 'IMAP_UNAVAILABLE'
  | 'IMAP_HOST_NOT_ALLOWED'
  | 'IMAP_ERROR'
  | 'AMBIGUOUS_RESULT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'RESPONSE_TOO_LARGE'
  | 'INTERNAL';

/**
 * An error whose message is safe to return to the MCP client: it never contains
 * credentials, raw IMAP responses or message content.
 */
export class ToolError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'ToolError';
  }
}

interface ImapLikeError {
  code?: unknown;
  authenticationFailed?: unknown;
  serverResponseCode?: unknown;
}

/**
 * Maps any error thrown during an IMAP operation to a ToolError with a generic,
 * safe message. The original error is not exposed.
 */
export function toToolError(err: unknown): ToolError {
  if (err instanceof ToolError) return err;
  const e = (err ?? {}) as ImapLikeError;
  const code = typeof e.code === 'string' ? e.code : '';
  if (e.authenticationFailed === true || code === 'AUTHENTICATIONFAILED') {
    return new ToolError('IMAP_AUTH_FAILED', 'The mail server rejected the configured credentials.');
  }
  if (
    [
      'ECONNREFUSED',
      'ENOTFOUND',
      'EAI_AGAIN',
      'ECONNRESET',
      'EHOSTUNREACH',
      'ENETUNREACH',
      'EPIPE',
      'CONNECT_TIMEOUT',
      'GREETING_TIMEOUT',
      'UPGRADE_TIMEOUT',
      'StateLogout',
      'ETIMEOUT',
      'NoConnection',
      'ClosedAfterConnectTLS',
      'ClosedAfterConnectText',
      'EConnectionClosed',
    ].includes(code)
  ) {
    return new ToolError('IMAP_UNAVAILABLE', 'The mail server is not reachable.', true);
  }
  if (
    code.startsWith('ERR_TLS') ||
    code.startsWith('CERT_') ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'
  ) {
    return new ToolError('IMAP_UNAVAILABLE', 'TLS verification of the mail server failed.');
  }
  if (code === 'LiteralTooLarge' || code === 'ResponseTooLarge' || code === 'TooManyTokens') {
    return new ToolError(
      'RESPONSE_TOO_LARGE',
      'The mail server response exceeded the configured size limit.',
    );
  }
  return new ToolError('IMAP_ERROR', 'The mail server returned an error.');
}
