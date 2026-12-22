---
created: 2026-02-23
updated: 2026-08-21
---
# Operator Inbox

Global alert channel for agents to flag issues needing human attention. Uses the existing mailbox infrastructure with `"operator"` as a reserved sentinel value for `toAgentId`.

## Design decisions

- **"operator" as reserved toAgentId:** Not a separate messaging system. Reuses `teammate_message` with a special recipient. Line 29 of `teammate-message.ts` bypasses team membership validation for `"operator"`.
- **Cross-team scanning:** `team.operatorInbox` iterates all teams' mailboxes because operator alerts should be global, not team-scoped. Returns messages where `toAgentId === "operator"` and `!readBy.includes("operator")`.
- **Polling over push:** No WebSocket broadcast from plugins. UI polls every 10 seconds using the existing `POLL_INTERVAL` pattern. Good enough for operator alerts.
- **Mark-read semantics:** `team.operatorMarkRead` adds `"operator"` to the `readBy` array. Messages persist in their team's mailbox but are filtered from the unread inbox view.

## Gateway methods

- `team.operatorInbox({ limit? })` -- cross-team scan, sorted by `sentAt` descending, capped at limit (default 50)
- `team.operatorMarkRead({ messageIds: string[] })` -- adds "operator" to readBy for matching messages across all teams

## UI component

`ui/src/components/OperatorInbox.tsx`:
- Bell icon button with red unread badge (count)
- shadcn Popover with ScrollArea dropdown
- Header: "Operator Alerts" + "Mark all read" button
- Message rows: subject, body preview (2 lines), sender agent, relative time, dismiss (X) button
- Empty state: "No alerts"
- Placed in `Layout.tsx` header between search bar and task counters

## API hooks

`ui/src/gateway/teamsApi.ts`:
- `getOperatorInbox()` and `markOperatorRead()` methods on `useTeamsApi()`
- `useOperatorInbox()` polling hook (10s interval) returning `messages`, `unreadCount`, `markRead`, `markAllRead`

## Read semantics (updated 2026-04-02)

- `readBy.length > 0` is the read check -- any reader counts, not specifically `"operator"`
- Bell popover shows both read and unread messages (limit 20) for history context
- Read messages render at 50% opacity; unread messages have red dot and dismiss button

## Sound alert logic (2026-04-02)

Sound effect filters by `readBy.length > 0` (not just message ID novelty). Locally dismissed IDs tracked in a ref to prevent re-alerting during server round-trips. `effectiveUnread` count computed client-side instead of using server's `total`.

## Agent access (updated 2026-04-02)

All agents (coordinators and workers) can now alert the operator. Previously only coordinators had instructions. Workers have `teammate_message` via `TOOLS_COMMUNICATION` but needed prompt guidance.

Updated files:
- `plugin/skills/job-worker/SKILL.md` -- "Alerting the Operator" section in base worker skill
- `runtime/assets/workspace-templates/worker/AGENTS.md` -- operator alert instructions (when-to/when-not-to)
- `runtime/src/agents/tools/registry/tool-schemas.ts` -- `toAgentId` description mentions `"operator"` special value
- `plugin/src/tools/teammate-message.ts` -- tool description mentions operator routing and UI bell

**Escalation hierarchy:** Workers should escalate to coordinator for routine issues. Alert operator directly only for genuine human-required blockers.

## UI component (updated 2026-04-02)

`ui/src/components/OperatorInbox.tsx`:
- Bell icon button with red unread badge (count)
- shadcn Popover with ScrollArea dropdown
- Compact notification rows (subject + timestamp) instead of card containers
- Shows last 20 messages including read (read at 50% opacity)
- Unread: red dot + dismiss button
- Placed in `Layout.tsx` header between search bar and task counters

## Known limitations

- **Orphaned messages from deleted jobs:** `job.operatorInbox` iterates `listJobs()` then fetches per job. Messages belonging to deleted jobs are invisible -- never queried. (Identified 2026-04-02, 9 of 20 jobIds affected.)

## API hooks

`ui/src/gateway/teamsApi.ts`:
- `getOperatorInbox()` and `markOperatorRead()` methods on `useTeamsApi()`
- `useOperatorInbox()` polling hook (10s interval) returning `messages`, `unreadCount`, `markRead`, `markAllRead`

## History

- 2026-02-23: Initial implementation with cross-team scanning and polling UI
- 2026-04-02: Fixed 5 bugs (onlyTaskFailureAlerts filter, sound re-fire, broken JSON, duplicate messages, orphaned jobs); universal agent access; compact UI redesign; readBy.length > 0 semantics

## Approved content and degraded credentials

An operator-authored and approved report body is authoritative content. The reporting skill may attach required metadata but must not re-template or silently rewrite the body; a newly discovered privacy concern pauses for review. Safe live validation stops at draft creation and proves that no external send occurred.

Configured credential failures must reach the operator independently of the failed consumer. Secrets activation emits typed degradation events; startup retains and replays them after subscribers attach, while reload alerts only newly degraded consumers and recovery re-arms notification. The durable main-session status and critical notify-only request are written in-app before attempting any external channel, so the broken channel cannot suppress its own web fallback. See an internal note and an internal note events.
