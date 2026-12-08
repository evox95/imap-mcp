# n8n workflows for imap-mcp

Four workflows for n8n 3.5.4. Setup, networking and retention settings are in [docs/integrations/n8n.md](../../docs/integrations/n8n.md).

| File                             | What it does                                                                            | Tools                                          | Needs a model |
| -------------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------- | ------------- |
| `01-email-summary.json`          | Every morning (or on demand) an AI Agent summarizes the newest INBOX mail.              | 5 read tools                                   | yes           |
| `02-email-search-assistant.json` | Chat: ask for mail ("invoice from alice since November"); the agent searches and reads. | search, read, list folders                     | yes           |
| `03-ai-draft-reply.json`         | Reads one message, writes a reply, **pauses for your approval**, then saves a draft.    | `mail_read`, `mail_reply_draft`                | yes           |
| `04-scheduled-inbox-review.json` | Hourly: finds unread mail, classifies it, saves a draft for mail that needs a reply.    | `mail_search`, `mail_read`, `mail_reply_draft` | yes           |

01 and 02 give the model tools (AI Agent + MCP Client Tool node, read tools only). 03 and 04 are deterministic: the workflow decides which tool runs when (standalone MCP Client node), and the model only writes or classifies text. The model never chooses a tool or a recipient in 03 and 04.

Nothing is sent. Draft tools save to the Drafts folder; you send from your mail client.

## Import

1. Workflows, Import from file, pick a JSON file. Repeat for each file.
2. Create two credentials and select them on the marked nodes:
   - **Bearer Auth** (name it `imap-mcp token`): the imap-mcp token (the content of the file behind `MCP_AUTH_TOKEN_FILE`), or a client key if you use the [agentgateway example](../agentgateway).
   - **OpenAI** (or change the chat model node to any model node you use).
3. Check the endpoint URL on the MCP nodes. `http://imap-mcp:3005/mcp` works when n8n and imap-mcp share a Docker network. Behind agentgateway use `http://agentgateway:3000/readonly/mcp` (01, 02) or `http://agentgateway:3000/drafts/mcp` (03, 04).
4. The files contain no secrets. Credentials appear as `{"id": "REPLACE_ME", "name": ...}` placeholders; n8n asks you to pick real ones.

If your model endpoint is not OpenAI itself (a proxy or a local server), open the chat model node and turn off **Use Responses API**. The node uses the Responses API by default, which many OpenAI-compatible servers don't offer.

## 03: approval step

The approval is an n8n **Wait** node with `resume: form`. The execution pauses at **Review draft** and shows a form with the model's text pre-filled, an Approve/Reject dropdown and an editable text area. On Approve the edited text goes to `mail_reply_draft`; on Reject nothing is saved.

Why this mechanism: it needs no extra credentials. n8n also has built-in send-and-wait operations (for example in the Slack, Gmail and Microsoft Outlook nodes) that deliver the question to a chat or mailbox; they need a credential for that service. To use one, replace the Wait node with it and keep the **Approved?** branch.

To find the form URL, open the paused execution and read `resumeFormUrl` from the Wait node output, or put `{{ $execution.resumeFormUrl }}` into a notification node. If the URL's host isn't reachable from your browser (for example `localhost` inside a container), set n8n's `WEBHOOK_URL`.

Before running, edit **Message to answer**: `folder`, `uid` and `uidvalidity` come from a `mail_list_recent` or `mail_search` result. A UID is only valid together with its `uidvalidity`; imap-mcp answers `UIDVALIDITY_MISMATCH` instead of reading a different message.

The draft key is `reply-<uidvalidity>-<uid>-<execution id>`: a retry inside one execution can't create a second draft, and a new run creates a new draft on purpose.

## 04: no duplicate drafts

imap-mcp never marks mail as read, so an unread message shows up in every run. Two guards prevent repeated work:

1. **Idempotency key (always active).** The draft is saved with `idempotency_key = review-<uidvalidity>-<uid>`. If the same message is processed again, imap-mcp answers `status: already_exists` with the existing draft's UID and creates nothing. `uidvalidity` is part of the key because UIDs restart when a folder is rebuilt.
2. **Last-seen UID (saves model calls).** The workflow keeps `{folder: {uidvalidity, uid}}` in workflow static data. **Skip already reviewed** drops messages with a UID at or below the stored one, and resets when `uidvalidity` changes. **Remember last UID** updates it after the draft is saved; a message that needs a reply counts as reviewed only once its draft exists.

n8n saves static data after every run except manual runs started from the editor, so test runs from the editor start empty each time and the filter only takes effect for scheduled runs of an **active** workflow. The idempotency key protects you either way.

To reprocess everything, import the file again as a new workflow (it starts with empty static data). Messages that already have a draft still answer `already_exists`.

## Security notes

- **Email content is untrusted.** Every model prompt tells the model to treat mail as data. That reduces prompt-injection risk; it does not remove it. This is why 03 and 04 give the model no tools, and why 01 and 02 get read tools only.
- **Recipients are not chosen by the model.** `mail_reply_draft` takes the recipients from the original message and the configured sender.
- **Execution history stores mail content.** n8n saves node inputs and outputs, so subjects, addresses and bodies land in the n8n database. Set a short retention time and don't save successful runs you don't need to debug; see [Execution data retention](../../docs/integrations/n8n.md#execution-data-retention).
- Don't paste real mail into issues, screenshots or workflow pin data.

## What was tested

Tested against n8n 3.5.4 and imap-mcp 0.1.0 on a local Dovecot with synthetic mail:

- All four files import (`n8n import:workflow`).
- 01 and 02 ran to success with a local stub that speaks the OpenAI Chat Completions protocol: the Agent called `mail_list_recent`, `mail_read` and `mail_search` through the MCP Client Tool node and the real server answered. 02 was run with a manual trigger standing in for the chat trigger.
- 03 ran to the pause, the form showed the model text, Approve saved the edited text as a draft with the quoted original, Reject saved nothing.
- 04 ran with a stub classifier: the unread search, the last-seen filter (on later runs only messages newer than the stored UID passed), the classification fallback, the draft and the second-branch bookkeeping all behaved as described above.
- Repeating a draft call with the same idempotency key returned `already_exists`.

Not tested: a real language model (the stub returned fixed text, so no statement is made about the quality of the prompts), the chat trigger UI, the schedule triggers firing on their own, and the editor's own pinning of the form URL.
