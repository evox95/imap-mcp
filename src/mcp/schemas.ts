import * as z from 'zod';

// Output schemas (raw shapes) advertised in tools/list and validated by the SDK.

const address = z.object({ name: z.string().nullable(), address: z.string().nullable() });
const recipient = z.object({ name: z.string().nullable(), address: z.string() });

const summary = z.object({
  uid: z.number().int(),
  uidvalidity: z.string(),
  folder: z.string(),
  message_id: z.string().nullable(),
  subject: z.string().nullable(),
  from: z.array(address),
  to: z.array(address),
  cc: z.array(address),
  date: z.string().nullable(),
  seen: z.boolean(),
  flagged: z.boolean(),
  answered: z.boolean(),
  draft: z.boolean(),
  size: z.number().int().nullable(),
  has_attachments: z.boolean().nullable(),
});

export const folderList = {
  folders: z.array(
    z.object({
      name: z.string(),
      path: z.string(),
      delimiter: z.string().nullable(),
      special_use: z.string().nullable(),
      selectable: z.boolean(),
      subscribed: z.boolean(),
    }),
  ),
};

export const messageList = {
  folder: z.string(),
  uidvalidity: z.string(),
  messages: z.array(summary),
  next_cursor: z.string().nullable(),
  total_matches: z
    .number()
    .int()
    .describe(
      'Messages the IMAP search matched from the cursor position on, before the has_attachments filter.',
    ),
};

export const readResult = {
  uid: z.number().int(),
  uidvalidity: z.string(),
  folder: z.string(),
  message_id: z.string().nullable(),
  in_reply_to: z.string().nullable(),
  references: z.array(z.string()),
  subject: z.string().nullable(),
  date: z.string().nullable(),
  from: z.array(address),
  reply_to: z.array(address),
  to: z.array(address),
  cc: z.array(address),
  bcc: z.array(address),
  seen: z.boolean(),
  size: z.number().int().nullable(),
  body: z.object({
    untrusted: z.literal(true),
    format: z.literal('text/plain'),
    source: z.enum(['plain', 'html', 'none']),
    text: z.string(),
    truncated: z.boolean(),
    original_length: z.number().int(),
  }),
  attachments: z.array(
    z.object({
      filename: z.string().nullable(),
      mime_type: z.string(),
      size: z.number().int(),
      disposition: z.string().nullable(),
      content_id: z.string().nullable(),
    }),
  ),
  message_truncated: z.boolean(),
  parse_errors: z.array(z.string()),
  notice: z.string(),
};

export const unreadCount = {
  folder: z.string(),
  unread: z.number().int(),
  total: z.number().int(),
};

export const draftResult = {
  status: z.enum(['created', 'already_exists']),
  saved_as_draft: z.literal(true),
  drafts_folder: z.string(),
  uid: z.number().int().nullable(),
  uidvalidity: z.string().nullable(),
  message_id: z.string(),
  to: z.array(recipient),
  cc: z.array(recipient),
  bcc: z.array(recipient),
  subject: z.string(),
  warnings: z.array(z.string()),
};
