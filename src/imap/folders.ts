import type { ImapFlow, ListResponse } from 'imapflow';
import { ToolError } from '../errors.js';

// eslint-disable-next-line no-control-regex
const INVALID_FOLDER_CHARS = /[\u0000-\u001f\u007f*%]/;
const MAX_FOLDER_LENGTH = 1000;

export interface FolderInfo {
  name: string;
  path: string;
  delimiter: string | null;
  special_use: string | null;
  selectable: boolean;
  subscribed: boolean;
}

/** INBOX is case-insensitive (RFC 3501 5.1); ASCII-only folding, so "ınbox" is not INBOX. */
export function isInbox(path: string): boolean {
  return /^[Ii][Nn][Bb][Oo][Xx]$/.test(path);
}

/**
 * Compares IMAP paths. INBOX is case-insensitive; every other name must match
 * exactly as the server lists it. No Unicode normalization: two folders whose
 * names differ only in normalization are different folders.
 */
export function samePath(a: string, b: string): boolean {
  if (isInbox(a) || isInbox(b)) return isInbox(a) && isInbox(b);
  return a === b;
}

/** Folder allowlist. `*` allows every folder the server lists. */
export class FolderPolicy {
  private readonly all: boolean;

  constructor(private readonly allowed: string[]) {
    this.all = allowed.includes('*');
  }

  isAllowed(path: string): boolean {
    return this.all || this.allowed.some((a) => samePath(a, path));
  }
}

/** Validates a folder argument before it is compared with anything. */
export function validateFolderArgument(folder: string): string {
  if (folder.length === 0 || folder.length > MAX_FOLDER_LENGTH || INVALID_FOLDER_CHARS.test(folder)) {
    throw new ToolError('INVALID_ARGUMENT', 'Invalid folder name.');
  }
  return folder;
}

function toInfo(entry: ListResponse): FolderInfo {
  return {
    name: entry.name,
    path: entry.path,
    delimiter: entry.delimiter || null,
    special_use: entry.specialUseSource === 'extension' ? (entry.specialUse ?? null) : null,
    selectable: !entry.flags.has('\\Noselect') && !entry.flags.has('\\NonExistent'),
    subscribed: entry.subscribed,
  };
}

/** Lists the folders the policy allows, in server order. */
export async function listAllowedFolders(client: ImapFlow, policy: FolderPolicy): Promise<FolderInfo[]> {
  const entries = await client.list();
  return entries.filter((e) => policy.isAllowed(e.path)).map(toInfo);
}

/**
 * Resolves an agent-supplied folder to the exact path the server lists.
 * The allowlist is checked first, so a disallowed folder yields the same error
 * whether or not it exists.
 */
export async function resolveFolder(
  client: ImapFlow,
  policy: FolderPolicy,
  requested: string,
): Promise<string> {
  const folder = validateFolderArgument(requested);
  if (!policy.isAllowed(folder)) {
    throw new ToolError('FOLDER_NOT_ALLOWED', 'This folder is not available to this server.');
  }
  if (isInbox(folder)) return 'INBOX';
  const entries = await client.list();
  const match = entries.find((e) => samePath(e.path, folder));
  if (!match || !toInfo(match).selectable) {
    throw new ToolError('FOLDER_NOT_FOUND', 'The folder does not exist on the mail server.');
  }
  // Re-check on the canonical path the server reports.
  if (!policy.isAllowed(match.path)) {
    throw new ToolError('FOLDER_NOT_ALLOWED', 'This folder is not available to this server.');
  }
  return match.path;
}

/**
 * Finds the folder drafts are written to: the configured folder if set
 * (it must exist), otherwise the folder flagged \Drafts through SPECIAL-USE.
 * Never creates a folder and never falls back to INBOX.
 */
export async function resolveDraftsFolder(client: ImapFlow, configured: string | undefined): Promise<string> {
  const entries = await client.list();
  let match: ListResponse | undefined;
  if (configured !== undefined) {
    match = entries.find((e) => samePath(e.path, configured));
  } else {
    match = entries.find((e) => e.specialUse === '\\Drafts' && e.specialUseSource === 'extension');
  }
  if (!match || isInbox(match.path) || !toInfo(match).selectable) {
    throw new ToolError(
      'DRAFTS_FOLDER_UNAVAILABLE',
      configured !== undefined
        ? 'The configured drafts folder (IMAP_DRAFTS_FOLDER) does not exist or cannot hold messages.'
        : 'No drafts folder is flagged \\Drafts by the mail server; set IMAP_DRAFTS_FOLDER.',
    );
  }
  return match.path;
}
