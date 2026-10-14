---
name: gws-gmail
version: 1.1.0
description: "Gmail: Send, read, and manage email."
metadata:
  player-one:
    emoji: "📧"
    category: "productivity"
    requires:
      bins: ["gws"]
    cliHelp: "gws gmail --help"
tier: deferred
---

# gmail (v1)

> **PREREQUISITE:** Read `../gws-shared/SKILL.md` for auth, global flags, and security rules. If missing, run `gws generate-skills` to create it.

```bash
gws gmail <resource> <method> [flags]
```

## Helper Commands

| Command | Description |
|---------|-------------|
| [`+send`](../gws-gmail-send/SKILL.md) | Send an email |
| [`+triage`](../gws-gmail-triage/SKILL.md) | Show unread inbox summary (sender, subject, date) |
| [`+watch`](../gws-gmail-watch/SKILL.md) | Watch for new emails and stream them as NDJSON |

## API Resources

### users

  - `getProfile` — Gets the current user's Gmail profile.
  - `stop` — Stop receiving push notifications for the given user mailbox.
  - `watch` — Set up or update a push notification watch on the given user mailbox.
  - `drafts` — Operations on the 'drafts' resource
  - `history` — Operations on the 'history' resource
  - `labels` — Operations on the 'labels' resource
  - `messages` — Operations on the 'messages' resource
  - `settings` — Operations on the 'settings' resource
  - `threads` — Operations on the 'threads' resource

## Working through many messages

Segment with `messages.list` queries before you fetch anything individually. Gmail's query syntax is the cheapest classifier available: a query that already proves what you were going to check per message (sender, subject, label, age, `is:unread`) leaves nothing to inspect, so a handful of `list` calls replaces dozens of per-message `get` calls. Write the segments so they are disjoint and no message needs reconciling across two of them.

Then act on a segment in one call rather than per message. `users.messages.batchModify` takes up to 1000 ids in its body -- `{"ids": [...], "addLabelIds": [...], "removeLabelIds": [...]}`, with `userId` as the path parameter -- and marking read is `"removeLabelIds": ["UNREAD"]`. **It answers with an empty body on success**, so its response says nothing about what changed: run the segment's `messages.list` again afterwards and report from that, never from the silence.

## Filters and the vacation reply

Reading them (`users.settings.filters.list` and `get`, `users.settings.getVacation`) works on any Gmail connection. Creating or deleting a filter and changing the vacation reply need the connection's opt-in **Gmail settings** option, which adds the one Google permission that Gmail read/write lacks. Gmail has no filter update: change a filter by creating the new one, then deleting the old.

Before a filter or vacation change, check `connections` `action:"status"` with the connection reference: its `gmail-settings` row reads `readwrite` when the option is on. When it reads `none`, or Player One refuses the command because Gmail settings is not turned on, do not run or retry it. Ask the operator whether to turn the option on, telling them that filters can archive, delete or relabel incoming mail, and follow "Adding services or access later" in `google-workspace` when they agree. `connections` belongs to the owner's main agent; any other agent reports the needed option to the operator instead.

Forwarding, auto-forwarding, delegates and send-as aliases need a Google permission Player One does not request. An error for one of those is final: tell the operator Player One cannot change it, and do not reconnect.

## Attachments

`users.messages.attachments.get` answers JSON, `{"size": <bytes>, "data": "<base64url>"}`, never media, so `-o` saves nothing for it, and the answer is usually far larger than a tool result shows. Save the whole answer with exec's `outputFile`, then decode `data` into the real file with a plain command. Leave `workdir` out of both, so both work in the same workspace:

```json
{
  "command": "gws gmail users messages attachments get --params '{\"userId\":\"me\",\"messageId\":\"<message-id>\",\"id\":\"<attachment-id>\"}'",
  "connectionRef": { "source": "connection", "provider": "player-one", "adapter": "google-workspace", "id": "<connected-account-id>" },
  "outputFile": "attachments/invoice.json"
}
```

```bash
python3 -c 'import base64,json,sys; d=json.load(open(sys.argv[1]))["data"]; open(sys.argv[2],"wb").write(base64.urlsafe_b64decode(d+"="*(-len(d)%4)))' attachments/invoice.json attachments/invoice.pdf
```

`messages.get` with `"format": "full"` gives each attachment's part: `filename`, `mimeType`, `body.size` and `body.attachmentId`. Before you read the decoded file or say what is in it, check it with `ls -l` (the size should equal `size`) and `file` (`pdfinfo` for a PDF). Never describe the contents of a file you have not read from disk.

## Discovering Commands

Before calling any API method, inspect it:

```bash
# Browse resources and methods
gws gmail --help

# Inspect a method's required params, types, and defaults
gws schema gmail.<resource>.<method>
```

Use `gws schema` output to build your `--params` and `--json` flags.

