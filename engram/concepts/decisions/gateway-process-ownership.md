---
created: 2026-08-10
updated: 2026-08-10
---

# Gateway process ownership and native channel pairing

The gateway is the only process allowed to run stateful plugin boot, Vault
registration, warm-up and the shared readiness contract. A nested Player One CLI
command (pairing, plugins list, and so on) is a utility process and must never
activate the gateway lifecycle. This decision records the process-ownership
seam that enforces that boundary, plus the native pairing path that removes the
reason agents reached for a nested CLI in the first place.

Full verbatim detail lives in the event log: an internal note.

## Why this exists (incident)

A sandboxed agent followed the shipped Slack setup guidance and ran
`openclaw pairing approve slack <code>` through `exec`. Pairing registration
used the generic plugin CLI registrar only to populate channel discovery, but
that registrar loaded every plugin, including Player One's orchestration plugin, and
ran its stateful `register()` path inside the utility process. The sandbox
child could not load the owner-only Player One Vault key provider, yet its plugin
boot and warm-up shared the gateway's readiness paths, so it overwrote
`/tmp/gateway-ready.json` with a non-ready state. The live gateway then returned
503 from its liveness surface and the supervisor restarted the instance, making
a local pairing approval look like a gateway crash.

Two distinct gaps: pairing CLI discovery did far more plugin work than needed,
and stateful gateway activation had no authoritative process-ownership
boundary. Fixing only one would have left the same failure class reachable from
another nested Player One CLI command, so both were addressed.

## PID-local gateway ownership (current)

The process-ownership seam lives in
`runtime/src/infra/gateway-process-context.ts`, exporting
`isGatewayProcess()` and `claimGatewayProcessOwnership()`. The gateway claims
ownership before constructing the gateway and plugin runtime and releases it
only after a proven successful close (`startGatewayServer()` is in
`runtime/src/gateway/server.impl.ts`). If startup or close fails before
complete teardown can be proved, the process retains ownership, so partially
live gateway resources cannot be mistaken for a utility process.

Ownership lives on `globalThis` under a stable symbol and records the current
PID plus a set of lifecycle claim symbols. Claims support overlapping gateway
lifecycles and idempotent release. Malformed, stale and foreign-PID state fail
closed. A child process cannot inherit the claim because it is neither an
environment flag nor an argv heuristic.

The plugin runtime exposes this as the read-only `api.runtime.process.isGateway`
property (`runtime/src/plugins/runtime/index.ts`, typed in
`runtime/types-core.ts`), evaluated from current lifecycle ownership rather than
argv, inherited shell variables or command names.

## Fail-closed plugin and readiness guards

The orchestration plugin `register()` returns before any boot, Vault
registration, logger wiring, handler registration, tool wrapping or service
registration unless `api.runtime.process.isGateway` is explicitly `true`
(guard at `plugin/index.ts:185`; missing runtime context is treated as
unowned).

Warm-up has an independent defence in `runtime/src/platform/gateway-warmup.ts`:
`ensureGatewayWarmup(api)` is inert outside an owned gateway, and
`persistGatewayWarmupState(state, api?)` requires an explicitly
gateway-owned plugin API before it can change process globals or the
`/tmp/gateway-ready` and `/tmp/gateway-ready.json` files. An accidental direct
call without context also fails closed. These guards make utility-process
plugin loads harmless even if another CLI surface still reaches generic plugin
registration, protecting the shared readiness contract independently of the
pairing-specific fix.

## Pairing CLI discovery correction

The built-in `openclaw pairing` CLI remains an agent-capable utility surface.
Its registrar now calls
`ensurePluginRegistryLoaded({ scope: "channels", throwOnLoadError: false })`
before registering the built-in pairing commands
(`runtime/src/cli/program/register.subclis.ts:220`;
`ensurePluginRegistryLoaded` is defined in
`runtime/src/cli/plugin-registry.ts`). This preserves extension-channel
discovery without loading unrelated plugin CLI commands or invoking the
all-plugin registrar. Tolerant loading keeps healthy pairing channels available
when an unrelated channel plugin fails, while the registry still records the
failure for diagnostics.

## Native channel pairing path (preferred)

Agents no longer need a nested CLI process for inbound DM approval. Player One
owns the generic `channel.pair.list` and `channel.pair.approve` gateway methods
(`runtime/src/gateway/server-methods/channel-pairing.ts`) and the native
`channel_pairing` tool with `list` and `approve` actions
(`runtime/src/agents/tools/channel-pairing-tool.ts`, registered in
`openclaw-tools.ts`). The implementation resolves any registered
pairing-capable channel, supports an optional account ID, and updates the
persistent pairing allow-list through the gateway's local pairing store
(`runtime/src/pairing/pairing-store.ts`) without loading channel credentials
or sending a channel notification.

Access and gating:

- Both RPC methods require the `operator.pairing` scope
  (`PAIRING_SCOPE` in `runtime/src/gateway/method-scopes.ts`).
- The native tool is `ownerOnly`, provisioned through the owner-facing main
  tool group, and constructed only for the configured default agent. Factory
  gating resolves the trusted `requesterAgentIdOverride` before the session
  key, so a worker cron or hook context cannot acquire the tool through a
  misleading main-shaped session key.
- Strict schemas. List results project only `id`, `code`, `createdAt`, optional
  `lastSeenAt` and optional derived `accountId`. Approval returns only the
  channel, approved sender ID and authoritative account ID when known. Raw
  pairing-store `meta` and the complete request object never cross the RPC
  boundary. When the caller omits `accountId`, the result derives it from the
  matched store entry.

Approval is retry-safe across the two persistent files. The store adds the
sender to `allowFrom` before removing the pending request. If the allow-list
write fails, the code stays pending and can be retried. If the later
pending-request write fails after the allow-list succeeds, retry stays safe
because adding the same allow-list entry is idempotent.

## Inbound reply and shipped guidance

The inbound pairing reply no longer hands an unknown sender a shell command. It
identifies Player One, returns the pairing code and asks the sender to give the code
to the Player One owner for approval. Shared `config-channels` guidance explains
owner-reviewed pairing for any channel; the Slack and WhatsApp setup skills use
`channel_pairing`, require a list-first check and preserve account scoping.
Slack guidance requires the agent to verify channel, account, sender and code
before approving, then ask the sender to send a new message because approval
neither replays the blocked DM nor notifies them. The real boundary shipped in
guidance: prefer the native pairing tool and load it through normal
tool-loading; agent-run `openclaw` CLI use remains supported, but a utility CLI
process must never activate the gateway lifecycle, and operators are never
asked to perform terminal work.

## Email channel utility-process activation follow-up

Channel-scoped discovery still found one stateful registration misuse. The
external email channel started its IMAP runtime directly inside
`defineChannelPluginEntry(...).registerFull()`. Because pairing discovery
legitimately loads channel plugins in full registration mode, a configured
email account kept the utility process alive after the pairing command
finished.

A central guard around every channel `registerFull()` callback was rejected
after auditing all callers: bundled channels use that callback to declare valid
CLI commands, tools, hooks, gateway methods and routes, so blocking it outside
a gateway would break surfaces such as the Matrix CLI. Instead, email's
registration (`runtime/extensions/email/index.ts`) is side-effect free: one
`registerChannel`, no service, no IMAP, no state-dir read (pinned by the
extension's `test/plugin-entry.test.ts`). The gateway's channel manager starts
and stops IMAP per account through the channel's `gateway.startAccount` and
`gateway.stopAccount` hooks, so a utility process that loads the plugin in
full registration mode never opens a mailbox. Shutdown clears both the
runtime singleton and its process-wide bootstrap guard, so a later in-process
gateway lifecycle can start the accounts again.

### Separate packaging defect (still open)

The same acceptance exposed an unrelated packaging defect: the tracked
`runtime/openclaw.mjs` is committed as git mode `0644`
(non-executable), and the bare-metal `openclaw` symlink follows that target, so
direct invocation exits with permission denied even though `node openclaw.mjs`
works. The executable mode and an install-time assertion remain follow-up work.
Do not confuse this with the resolved email lifecycle hang. (As of writing the
tree still shows `100644` for `runtime/openclaw.mjs`.)

## Deliberate remaining architecture work

This change does not complete a pure declaration/activation split. The plugin
`register()` still combines registry declarations with stateful boot, and the
gateway takes one-time snapshots of some registered handlers, tools and
services. Moving only `runBootSequence()` behind a later service start would
register required declarations too late. The early ownership guard is therefore
the safe boundary, not the final architecture. A deeper change must make
declarations side-effect free and available during registry construction, then
move Vault loading, provisioning, warm-up and other stateful work behind an
owned gateway lifecycle without missing the gateway's registry snapshots.

## Verification (from the session)

- Process-ownership and plugin-guard tests cover default-unowned behaviour,
  overlapping lifecycle claims, child-process non-inheritance, malformed and
  foreign-PID fail-closed handling, release after successful close, retained
  ownership when teardown cannot be proved, runtime exposure, guard ordering,
  inert utility-process warm-up and gateway-only readiness writes
  (`tests/unit/plugin-gateway-ownership.test.ts`).
- Pairing CLI discovery: 21 tests across
  `runtime/src/cli/program/register.subclis.test.ts`,
  `runtime/src/cli/plugin-registry.test.ts` and
  `runtime/src/cli/pairing-cli.test.ts`.
- Native RPC, agent gating and store: 26 tests across
  `runtime/src/gateway/server-methods/channel-pairing.test.ts`,
  `runtime/src/agents/openclaw-tools.owner-authorization.test.ts` and
  `runtime/src/pairing/pairing-store.test.ts`.
- A registration-time `api.runtime.process` read initially tripped a
  loader-proxy regression: the property fell through to `resolveRuntime()` and
  invoked Jiti during test collection. Serving `process` as a lightweight
  proxy-owned field fixed it.
- Live utility-process isolation was verified on the installed dev build with
  isolated HOME, state and pairing-store paths: service state, cgroup process
  list, and readiness/boot-timing file hashes were byte-identical before and
  after `openclaw pairing list` and `openclaw plugins list` runs; health stayed
  good, restart count zero, and the journal showed no gateway start, stop,
  `runBootSequence` or warm-up activity.

## Related

- [[concepts/decisions/agent-tool-groups]] -- owner-facing main tool group that
  provisions the `channel_pairing` tool.
- Obvious related nodes named in the capture (create/verify on next pass):
  `concepts/problems/plugin-double-evaluation`,
  `concepts/problems/jiti-warmup-blockage`,
  `concepts/problems/workspace-plugin-gotchas`,
  `concepts/projects/channel-runtime-lifecycle`.

## History

- 2026-08-10: Created from inbox note
  `2026-08-09-gateway-process-ownership-and-native-channel-pairing`. Claims
  verified against the tree (gateway-process-context.ts, plugin index.ts:185
  guard, gateway-warmup.ts, channel-pairing RPC/tool, register.subclis.ts
  channels-scoped loader, email-channel-runtime service, openclaw.mjs still
  `100644`).
