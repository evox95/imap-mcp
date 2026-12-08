// Seeds a fresh test mailbox on the local test Dovecot. Synthetic data only.
import { readFileSync } from 'node:fs';
import { ImapFlow } from 'imapflow';

const [user, caFile] = process.argv.slice(2);
const client = new ImapFlow({
  host: 'localhost',
  port: 31993,
  secure: true,
  auth: { user, pass: 'test-password' },
  tls: { ca: readFileSync(caFile) },
  logger: false,
});
await client.connect();
await client.mailboxOpen('INBOX', { readOnly: true });
await client.mailboxClose();
const msg = (id, subject, body, seen) => ({
  raw: `From: Alice <alice@example.test>\r\nTo: owner@example.test\r\nSubject: ${subject}\r\nMessage-ID: <${id}@example.test>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}\r\n`,
  seen,
});
// A ~4.5 MiB message, read by the client under the container memory limit.
const big = msg('e2e-big', 'E2E large', 'x'.repeat(76).concat('\r\n').repeat(60_000), true);
for (const m of [
  big,
  msg('e2e-1', 'E2E first', 'secret-body-marker one', true),
  msg('e2e-2', 'E2E second', 'secret-body-marker two', false),
]) {
  await client.append('INBOX', m.raw, m.seen ? ['\\Seen'] : []);
}
await client.logout();
