---
date: 2026-06-29
topic: new "open chat" notification type -- a one-click bell nudge that opens a fresh chat with an agent (default main) and auto-sends a starting prompt; centralized notifyOpenChat() helper + operator_open_chat agent tool, built on the operator_requests registry
---

# "Open chat" notifications: click the bell -> a chat opens and starts a prompt

A new notification type. Clicking it in the operator bell opens a **fresh chat**
with a chosen agent (defaults to `main`) and auto-sends a starting prompt as the
operator's first message -- e.g. a "Learn about the new memory systems" nudge
that opens a chat asking *"Explain the new memory systems layout and how I can
use it?"*. Built so it's reusable from **server/migration code** and from
**agents** alike. Shipped as a plugin + UI change (no gateway/player-one change).

## Data model -- reuse the operator_requests registry, add an `action`

Rather than a new table, this rides the existing operator-channel registry
(`plugin/src/operatorChannel.ts`, table `operator_requests` in
`plugin/src/db.ts`). New optional column **`action`** (TEXT/JSON), via
`migrateAddColumn(db, "operator_requests", "action", "TEXT")`:

```
OperatorRequestAction = { kind: "open_chat"; agentId?; prompt; label? }
```

Persisted in the `askOperator` INSERT and parsed back in `rowToRequest`, exactly
like the existing `source`/`channels` JSON. **No protocol-schema change was
needed**: the `operator.*` gateway methods (`setup-operator-channel.ts`) are
registered with loose `any` and `respond(true, { requests })`, so the new field
flows straight to the UI (mirrored as `OperatorRequestAction` in
`ui/src/gateway/jobsApi.ts`).

## Two entry points (the "centralized system" the operator asked for)

- **Server / migration / platform code:** `notifyOpenChat({ prompt, message?,
  agentId?, buttonLabel?, source?, urgency? })` in `operatorChannel.ts`. Wraps
  `askOperator` with `channels: ["in-app"]`, `expectReply: false`, and the
  `open_chat` action. Crucially it does **NOT** auto-cancel the row (unlike
  `operator_notify`, which cancels immediately) -- it stays `status: "pending"`
  so it shows in the bell until clicked or dismissed.
- **Agents:** new tool `operator_open_chat(prompt, message?, agentId?,
  buttonLabel?)` (`plugin/src/tools/operator-open-chat.ts`), registered in
  `register-agent-tools.ts`, exposed alongside `operator_notify` in
  `toolsets.ts` (coordinator-control + operator groups) and `prompt-config.ts`
  (coordinator kernel). Documented in `plugin/skills/communication/SKILL.md`.

### Scope decisions (the non-obvious bits)

- **In-app only.** The open-chat action has no meaning on Telegram/email, so
  `notifyOpenChat` hard-routes to `["in-app"]` -- no external fan-out.
- **Withheld from sandboxed (customer-facing) agents.** `operator_notify` (a
  passive alert) is in the `sandbox` kernel; `operator_open_chat` deliberately is
  NOT -- driving the operator's main UI into a specific chat is a richer
  affordance kept to trusted internal agents (coordinator/main).
- **Positive, not red.** In `OperatorInbox.tsx` these render as a green
  "Open chat" nudge with the positive chime, and they count toward
  `positiveUnreadCount`, not `negativeUnread`. Pending `operator_ask`
  reply-requests stay red/negative as before. Split via `isOpenChatNudge()`
  (`req.action?.kind === "open_chat"`).

## Click -> chat: reuse the auto-send primitive, deliver via router state

The chat-start half reuses the existing one-shot auto-send
(`ui/src/lib/hiddenKickoff.ts`'s `AutoSendMessageConfig`, consumed by
`AgentRuntimeProvider` with a fire-once `autoSendConsumedRef` + `onlyWhenEmpty`).

New plumbing (`ui/src/lib/chatKickoff.ts`): clicking the nudge calls
`navigateToChatKickoff(navigate, prompt, agentId)` -> navigates to `/chat/<agent>`
(bare `/chat` for main) with the prompt in **React Router `location.state`**
(not the URL -- no length/encoding limits, not a leaky/shareable link).
`Index.tsx` reads `location.state.kickoff` on a fresh chat and turns it into
`autoSendMessage={flowAutoSend ?? kickoffAutoSend}` with `onlyWhenEmpty: true`,
so it lands as a normal visible first user message and fires exactly once. This
mirrors the existing `?autoStart=1` -> `flowAutoSend` pattern for llm-stepped
flows.

**Known edge (accepted):** manually reloading the exact transient
`/chat/<agent>` kickoff URL in the moment before it flips to the real session
path could re-send -- the same property the flow `?autoStart=1` path already
has. Once the chat starts, the URL flips to the session path and reloads are
clean.

## Files

Plugin: `db.ts`, `operatorChannel.ts`, `tools/operator-open-chat.ts` (new),
`register-agent-tools.ts`, `toolsets.ts`, `prompt-config.ts`,
`skills/communication/SKILL.md`.
UI: `gateway/jobsApi.ts`, `lib/chatKickoff.ts` (new),
`components/OperatorInbox.tsx`, `pages/Index.tsx`.

Commit `2e710374`. Related: the operator channel / communication system
(`plugin/skills/communication/SKILL.md`, an internal plan), the
auto-send/onboarding kickoff primitive (`ui/src/lib/hiddenKickoff.ts`,
`onboardingSession.ts`).

## Shipped + verified on dev-host (2026-06-29)

Deployed plugin + UI to **dev-host** (`deploy-plugin-dev-host.sh` + `deploy-ui-dev-host.sh`) --
plugin only, no gateway/player-one change. The plugin restart ran the
`migrateAddColumn` and `operator_requests.action` now exists on dev-host's
`orchestration.db`. Verified end-to-end by driving the real tool path: an
`agent` RPC told `main` to call `operator_open_chat`, which created a `pending`,
`channels:["in-app"]` row (`op_mqz0kyx3_a9c73c54`) with the `open_chat` action --
i.e. it shows in dev-host's bell as a green "Open chat" nudge.

Verification recipe (reusable for any operator/agent tool):
```bash
# fire the tool via main (paired-device write RPC; dev-host is the default target)
node debug/openclaw-test/rpc-debug.mjs agent '{"agentId":"main",
  "sessionKey":"agent:main:aa:<probe>","idempotencyKey":"<probe>",
  "message":"call operator_open_chat once with message=... prompt=..."}'
# confirm the row landed
ssh operator@build-host.example.com "sqlite3 ~/.openclaw/jobs/orchestration.db \
  \"SELECT id,status,action FROM operator_requests WHERE action LIKE '%open_chat%' ORDER BY createdAt DESC LIMIT 1;\""
```

Deploy gotcha: `deploy-plugin-dev-host.sh`'s asset scp (skills/skill-data/flowdown/
templates) can run past a 6-min foreground wrapper timeout even though the
deploy itself finishes -- run it backgrounded (or with a longer timeout) and
verify completion out-of-band (gateway `is-active`, bundle mtime, the migrated
column) rather than trusting the wrapper's exit.

## Click bug: bare /chat churns the runtime key and drops the auto-send (fixed)

The first cut navigated the nudge to bare `/chat` (sessionless). It FAILED --
the click dropped you on the homepage and sent nothing (verified: zero new
sessions created on the box). Root cause is Index's runtime-key derivation: with
no session in the URL, `runtimeKey = ${selected.id}:${chatNonce}`, and
`selected.id` briefly churns while the agent list settles (the "coordinator
flash" Index already warns about), so `ChatArtifactWorkspace` REMOUNTS one or
more times in the first few hundred ms. Each remount resets `autoSendConsumedRef`
and cancels the one-shot 150ms auto-send timer -> the kickoff never fires.

Fix (commit `054d0908`): `navigateToChatKickoff` now mints a FRESH unique
session-key PATH -- `agent:<id>:aa:nudge-<ts>-<rand>` -> `/chat/agent/<id>/aa/...`
-- instead of bare `/chat`. A session path makes `renderSessionKey =
sessionKeyFromPath` (stable from first render), so the runtime key is pinned, the
chat mounts ONCE, and the auto-send lands. Same stability trick flow-edit
(`...:aa:flow-edit-<slug>`) and onboarding (`ONBOARDING_SESSION_KEY`) already
use. `kickoffAutoSend` now fires on the mere presence of `location.state.kickoff`
(no longer gated on "no session path"), `onlyWhenEmpty` for reload-safety.
Confirmed working by the operator.

**General lesson:** a one-shot `autoSendMessage` only fires reliably on a chat
whose runtime key is STABLE at mount. Bare `/chat` (sessionless) is not -- route
auto-send chats through a session-key path.

## Deploy + test-seed notes (this session)

- **Build-local deploy ships the working tree -- no push needed.**
  `deploy-plugin-dev-host.sh` / `deploy-ui-dev-host.sh` build locally and scp artifacts
  straight to the host; only the remote-build path (`deploy-remote.sh ... <ref>`)
  pulls from GitHub and needs a push. Verified dev-host's served bundle by grepping
  `~/.openclaw/extensions/team-orchestration/ui-dist/assets` for code-unique
  string literals (`"open_chat"`, `"Open a chat and start this prompt"`,
  `nudge-`) -- string literals survive minification, function names don't.
- **Seed a test notification deterministically.** Driving the tool via an
  `agent` RPC (main calls `operator_open_chat`) works but is LLM-non-deterministic
  (1 of 2 attempts didn't fire). To get a known-pending nudge for UI testing,
  INSERT directly into `operator_requests` (status `pending`, `channels
  ["in-app"]`, the `open_chat` action) -- `operator.listRequests` reads the table
  fresh per call, so the UI shows it on next poll/reload.
