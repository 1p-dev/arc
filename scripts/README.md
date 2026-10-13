# Scripts

Utilities for converting Player One JSONL session files into readable markdown.

## Scripts

### convert-session-single.sh

Converts a single JSONL session to markdown. Extracts user/assistant messages, filters out noise (heartbeats, system messages, short replies), and skips sessions with fewer than 3 meaningful messages.

```bash
./convert-session-single.sh /path/to/session.jsonl [output_dir]
```

### convert-sessions.sh

Batch wrapper. Converts recent or all sessions, skipping already-converted files.

```bash
./convert-sessions.sh --recent 50    # most recent 50 (default)
./convert-sessions.sh --all          # everything
```

### session-watcher.sh

Live watcher that auto-converts sessions as they are written. Requires `inotify-tools` (Linux only).

```bash
./session-watcher.sh [sessions_dir]
```

## Notes

- Sessions are read from `~/.openclaw/agents/main/sessions` by default.
- Output goes to `memory/sessions/` relative to the workspace root.
- Requires `jq` for JSON parsing.
- Lane worktrees for the plugin migration: `./lane-worktree.sh <lane> create|status|merge|remove`; the script header is its documentation.
- Tenant boot rehearsal in Docker (does an existing tenant update seamlessly at this commit?): [`boot-matrix/README.md`](boot-matrix/README.md).
- One unattended live voice call on a tenant, with a PASS / FAIL table (the shakedown's Kubernetes voice call): [`voice-smoke/README.md`](voice-smoke/README.md).
