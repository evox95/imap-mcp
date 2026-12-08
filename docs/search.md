# Search behavior

`mail_search` translates its filters into one IMAP `SEARCH` command that the mail server runs. imap-mcp doesn't download the mailbox to search it locally. The results therefore depend on the server.

## How filters map to IMAP

| Filter            | IMAP search key | Notes                                                                                                                                                                         |
| ----------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `from`            | `FROM`          | Matches the From header.                                                                                                                                                      |
| `to`              | `OR TO … CC …`  | Matches To or Cc.                                                                                                                                                             |
| `subject`         | `SUBJECT`       |                                                                                                                                                                               |
| `body`            | `BODY`          | Searches the message body. Whether HTML parts and attachments are searched depends on the server.                                                                             |
| `since`           | `SINCE`         | Received (internal) date on or after the day.                                                                                                                                 |
| `before`          | `BEFORE`        | Received (internal) date before the day.                                                                                                                                      |
| `unread_only`     | `UNSEEN`        |                                                                                                                                                                               |
| `has_attachments` | none            | Not an IMAP key. imap-mcp reads the message structure of candidate messages and filters them. It examines at most 1,000 candidates per call and returns a cursor to continue. |

All filters are combined with AND. Non-ASCII text is sent with `CHARSET UTF-8`, so Polish and other non-Latin text works on servers that support UTF-8 searches.

## Differences between servers

RFC 3501, section 6.4.4, defines string matching as case-insensitive substring matching:

> In all search keys that use strings, a message matches the key if the string is a substring of the field. The matching is case-insensitive.

Not every server follows this exactly:

- Servers with a full-text index (for example Dovecot with an FTS plugin) often match whole words or word prefixes, and may apply language processing such as stemming.
- Some servers ignore diacritics or don't support `CHARSET UTF-8`. A server that rejects the charset returns an error, reported as `IMAP_ERROR`.
- Dates use the server's received date, which can differ from the `Date` header the sender wrote. `since` and `before` work on whole days in the server's time zone.
- Large mailboxes without an index can make body searches slow. Such a search is bounded by `REQUEST_TIMEOUT_MS`.

imap-mcp 0.1.0 was tested with Dovecot 2.4.5 without a full-text index. Behavior on other servers wasn't tested.

## Pagination

Results are ordered by UID, newest first. `next_cursor` continues after the last returned message. A cursor is bound to the folder, its UIDVALIDITY, and the filters, so it can't be reused with different filters. If the folder's UIDVALIDITY changes, the next call fails with `UIDVALIDITY_MISMATCH`; start again without a cursor.

`total_matches` counts the messages the IMAP search matched from the cursor position on, before the `has_attachments` filter.
