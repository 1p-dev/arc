---
name: gws-gmail
version: 1.0.0
description: "Gmail: Send, read, and manage email."
metadata:
  easy:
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

## Attachments

`users.messages.attachments.get` answers JSON, `{"size": <bytes>, "data": "<base64url>"}`, never media, so `-o` saves nothing for it: gws prints the whole encoded file to the output instead, and the tool result keeps only about the last 200,000 characters of that. A connected `gws` command cannot be piped or redirected either, so an attachment cannot be saved to a file or read through `gws`. `messages.get` with `"format": "full"` still names each attachment: its part's `filename`, `mimeType` and `body.size`. When the operator needs what is inside the attachment, say you cannot open Gmail attachments yet and ask them to add the file to this chat. Never describe the contents of a file you have not read from disk.

## Discovering Commands

Before calling any API method, inspect it:

```bash
# Browse resources and methods
gws gmail --help

# Inspect a method's required params, types, and defaults
gws schema gmail.<resource>.<method>
```

Use `gws schema` output to build your `--params` and `--json` flags.

