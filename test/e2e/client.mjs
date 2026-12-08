// Exercises a running imap-mcp over Streamable HTTP with the official SDK client.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const [url, token, phase] = process.argv.slice(2);
const fail = (m) => {
  console.error(`E2E FAIL: ${m}`);
  process.exit(1);
};
const client = new Client({ name: 'e2e', version: '0' });
await client.connect(
  new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }),
);
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  if (r.isError) fail(`${name}: ${r.content[0]?.text}`);
  return r.structuredContent;
};
const tools = (await client.listTools()).tools.map((t) => t.name).sort();
console.log('tools:', tools.join(','));
if (!tools.includes('mail_create_draft')) fail('draft tools missing in drafts mode');
const list = await call('mail_list_recent', {});
console.log('messages:', list.messages.length);
if (list.messages.length !== 3) fail('expected 3 seeded messages');
const before = list.messages.map((m) => `${m.uid}:${m.seen}`).join(',');
for (const m of list.messages) {
  const r = await call('mail_read', { folder: 'INBOX', uid: m.uid, uidvalidity: m.uidvalidity });
  if (r.subject === 'E2E large') {
    console.log(`large message: size=${r.size} truncated=${r.body.truncated} text=${r.body.text.length}`);
    if (!r.body.truncated) fail('large body not truncated');
  }
}
const after = (await call('mail_list_recent', {})).messages.map((m) => `${m.uid}:${m.seen}`).join(',');
if (before !== after) fail(`flags changed: ${before} -> ${after}`);
const draft = await call('mail_create_draft', {
  to: ['bob@example.test'],
  subject: 'E2E draft',
  body_text: 'Hello from e2e',
  idempotency_key: 'e2e-key-1',
});
console.log(`draft(${phase}):`, draft.status, draft.drafts_folder, draft.uid);
if (phase === 'first' && draft.status !== 'created') fail('expected created');
if (phase === 'after-restart' && draft.status !== 'already_exists')
  fail('expected already_exists after restart');
const reply = await call('mail_reply_draft', {
  source_folder: 'INBOX',
  source_uid: list.messages[0].uid,
  source_uidvalidity: list.uidvalidity,
  body_text: 'Thanks',
  idempotency_key: `e2e-reply-${phase}`,
});
console.log('reply:', reply.status, reply.subject, reply.to.map((r) => r.address).join(','));
await client.close();
console.log('E2E CLIENT OK');
