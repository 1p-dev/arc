---
name: session-logs
description: "Searching past session transcripts (older or parent conversations, a given day, a phrase across all sessions) with jq and rg when the user asks what was said or decided earlier and it is not in memory, plus per-session message, token, cost and tool-use counts from the raw logs. For any agent with a shell; where an instance's spend goes overall is model-usage."
tier: deferred
tags: [session, logs, history, search, conversations, recall]
metadata: { "player-one": { "emoji": "📜", "requires": { "bins": ["jq", "rg"] } } }
---

# session-logs

Search your complete conversation history stored in session JSONL files. Use this when a user references older/parent conversations or asks what was said before.

## Trigger

Use this skill when the user asks about prior chats, parent conversations, or historical context that isn't in memory files.

## Location

Session logs live under `<state-dir>/agents/<agentId>/sessions/`. Use the State directory and `agent=<id>` shown in the system prompt. In shell examples, set `STATE_DIR="${PLAYER_ONE_STATE_DIR:-$HOME/.1p}"` once.

- **`<session-id>.jsonl`** - Full conversation transcript per session
- The session **list + metadata** (keys, titles, models, timestamps) now lives in
  the runtime's SQLite store, not a `sessions.json` file. Enumerate and filter
  sessions with the `oc_sessions_list` tool (below); read the `.jsonl` transcripts
  for the actual conversation content.

## Structure

Each `.jsonl` file contains messages with:

- `type`: "session" (metadata) or "message"
- `timestamp`: ISO timestamp
- `message.role`: "user", "assistant", or "toolResult"
- `message.content[]`: Text, thinking, or tool calls (filter `type=="text"` for human-readable content)
- `message.usage.cost.total`: Cost per response

## Finding sessions with `oc_sessions_list`

To pick which sessions to inspect, call the `oc_sessions_list` tool instead of globbing the directory -- it reads the runtime session store and filters server-side. It lists your own tree unless asked: the sessions below you, one line each. For past conversations anywhere, pass `scope: "instance"` (every session you may see), and `full: true` for the fields below. Filters (all AND-combined, in either scope):

- `agentId` - restrict to one agent (e.g. `main`).
- `updatedAfter` / `updatedBefore` - absolute time range; epoch ms or an ISO date
  string (e.g. `"2026-06-14"`).
- `activeMinutes` - sessions updated within the last N minutes.
- `search` - matches the session key, label, displayName, subject, sessionId and
  -- when `includeDerivedTitles: true` -- the chat title.
- `regex: true` - treat `search` as a case-insensitive regular expression.
- `kinds` - filter by kind (`main`/`group`/`cron`/`hook`/`node`/`other`).
- `limit` bounds the result set on large stores; `messageLimit` attaches the last
  N messages per session.

Examples:

- Chats whose title starts with "Summarise":
  `{ "scope": "instance", "search": "^summari[sz]e", "regex": true, "includeDerivedTitles": true }`
- Main-agent chats from one day:
  `{ "scope": "instance", "agentId": "main", "updatedAfter": "2026-06-14", "updatedBefore": "2026-06-15" }`

With `full: true` each row carries `key`, `sessionId`, `transcriptPath`, `updatedAt`, plus model and token info. Use `transcriptPath` (or `<sessionId>.jsonl` under the agent's sessions dir) with the jq/rg patterns below to read content.

## Common Queries

### List all sessions by date and size

```bash
STATE_DIR="${PLAYER_ONE_STATE_DIR:-$HOME/.1p}"
for f in "$STATE_DIR"/agents/<agentId>/sessions/*.jsonl; do
  date=$(head -1 "$f" | jq -r '.timestamp' | cut -dT -f1)
  size=$(ls -lh "$f" | awk '{print $5}')
  echo "$date $size $(basename $f)"
done | sort -r
```

### Find sessions from a specific day

```bash
STATE_DIR="${PLAYER_ONE_STATE_DIR:-$HOME/.1p}"
for f in "$STATE_DIR"/agents/<agentId>/sessions/*.jsonl; do
  head -1 "$f" | jq -r '.timestamp' | grep -q "2026-01-06" && echo "$f"
done
```

### Extract user messages from a session

```bash
jq -r 'select(.message.role == "user") | .message.content[]? | select(.type == "text") | .text' <session>.jsonl
```

### Search for keyword in assistant responses

```bash
jq -r 'select(.message.role == "assistant") | .message.content[]? | select(.type == "text") | .text' <session>.jsonl | rg -i "keyword"
```

### Get total cost for a session

```bash
jq -s '[.[] | .message.usage.cost.total // 0] | add' <session>.jsonl
```

### Daily cost summary

```bash
STATE_DIR="${PLAYER_ONE_STATE_DIR:-$HOME/.1p}"
for f in "$STATE_DIR"/agents/<agentId>/sessions/*.jsonl; do
  date=$(head -1 "$f" | jq -r '.timestamp' | cut -dT -f1)
  cost=$(jq -s '[.[] | .message.usage.cost.total // 0] | add' "$f")
  echo "$date $cost"
done | awk '{a[$1]+=$2} END {for(d in a) print d, "$"a[d]}' | sort -r
```

### Count messages and tokens in a session

```bash
jq -s '{
  messages: length,
  user: [.[] | select(.message.role == "user")] | length,
  assistant: [.[] | select(.message.role == "assistant")] | length,
  first: .[0].timestamp,
  last: .[-1].timestamp
}' <session>.jsonl
```

### Tool usage breakdown

```bash
jq -r '.message.content[]? | select(.type == "toolCall") | .name' <session>.jsonl | sort | uniq -c | sort -rn
```

### Search across ALL sessions for a phrase

```bash
STATE_DIR="${PLAYER_ONE_STATE_DIR:-$HOME/.1p}"
rg -l "phrase" "$STATE_DIR"/agents/<agentId>/sessions/*.jsonl
```

## Tips

- Sessions are append-only JSONL (one JSON object per line)
- Large sessions can be several MB - use `head`/`tail` for sampling
- Use `oc_sessions_list` (above) to enumerate/filter sessions; the legacy `sessions.json` index is gone (the store is SQLite now)
- Deleted sessions have `.deleted.<timestamp>` suffix

## Fast text-only hint (low noise)

```bash
STATE_DIR="${PLAYER_ONE_STATE_DIR:-$HOME/.1p}"
jq -r 'select(.type=="message") | .message.content[]? | select(.type=="text") | .text' "$STATE_DIR"/agents/<agentId>/sessions/<id>.jsonl | rg 'keyword'
```
