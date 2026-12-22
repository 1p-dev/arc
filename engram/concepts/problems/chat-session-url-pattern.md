---
created: 2026-05-07
updated: 2026-05-07
---
# Chat Session URL Pattern

The only working route for opening a chat session is `/chat/<session-key-as-path>`, where colons in the session key are replaced with slashes.

```ts
navigate(`/chat/${sessionKey.replaceAll(":", "/")}`)
```

`/chat/*` is parsed back to a session key by replacing slashes with colons. There is no general `?session=<key>` parser for the main chat route, so `/?session=<key>` silently lands on the home route without selecting the session.

## Known Broken Call Sites

Notification clicks in `OperatorInbox.tsx` were fixed on 2026-05-07. The dead `/?session=<key>` pattern still needed migration in:

- `ui/src/pages/Jobs.tsx`
- `ui/src/components/TaskDetail.tsx`
- `ui/src/components/ActivityTimeline.tsx`

Check sibling AgentDetail chat-tab links before bulk replacing; `/agents/<name>?tab=Chats&session=<key>` is a different surface and may be valid.

## History

- 2026-05-07: Canonical route captured and OperatorInbox links fixed.
