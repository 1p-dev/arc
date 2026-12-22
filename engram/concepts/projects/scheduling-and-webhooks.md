---
created: 2026-06-23
updated: 2026-09-30
---
# Scheduling And Webhooks

Deferred, recurring, and condition-driven work uses two timing lanes plus a unified webhook direction.

## Timing Lanes

- Exact or short-delay work uses cron scheduled tasks.
- Approximate or ambient monitoring uses Sentry, the renamed heartbeat lane.
- Quick callbacks into the chat the agent is already in use the `timer` tool, which is itself cron-backed rather than a separate lane. See below.
- A reminder that needs to notify the operator should use an outbound channel such as email or chat-app messaging. Web chat is not a reminder destination because it does not notify.
- Cron `main` jobs run system events only. Agent turns that produce output should use isolated, current, or session targets.
- One-shot `at` schedules need an explicit offset or UTC conversion. Do not rely on `schedule.tz` for `at`.

Cron sessions retain ownership of command completion. Their session keys cannot register the ordinary interactive exec callback, so a scheduled turn must stay active until shell work ends. If an `exec` call yields, use bounded `process` polling and finish through the scheduled task's normal lifecycle. See an internal note and an internal note.

## Fixed-clock rules and editor preservation

The v0.3.267 `times` schedule is `{ kind: "times", rules: [{ days?: ["mon"], times: ["14:00", "16:00"] }], tz? }`, alongside at/every/cron. One task stays one job even when its weekday/time combinations differ. `runtime/src/cron/times.ts` owns 1–24 ordered rules, each with 1–24 sorted unique HH:MM values; omitted days means every day, exact duplicate rules disappear, and tz defaults to the runtime schedule zone (not the operator's display-time rule). Lenient input accepts a flat times/days shape as one rule, comma-separated times, weekday numbers and single-digit hours; only normalised rules are stored. Errors name the specific rule field before union-schema noise.

The evaluator compiles one croner pattern per distinct minute and takes the earliest next/latest previous firing. DST follows croner, including a single firing for doubled clock times and shifted nonexistent times; both cron and times share the wall-clock refire floor, disable-on-never and one catch-up replay. There is no stagger or anchor. The tool and `reschedule-self` accept rules; CLI creation flags remain absent and new-job defaults/presets remain cron.

The UI's Times tab edits several weekday/time rows using one shared timezone field. Saving sends schedule only if schedule fields changed, keeps an interval's anchor on every-to-every edits, preserves a cron job's absent timezone and converts one-shot ISO timestamps for datetime-local. `cron.status.timezone` supplies the runtime-zone placeholder; new cron forms still prefill the browser zone. The UI weekday/limit copy has no parity pin and remains a convention gap.

## Owner failure notices

`decideCronOwnerNotice` in `runtime/src/cron/owner-notice.ts` consumes recorded status, `CronRunErrorKind` and `CronRunDeliveryOutcome`, never model wording. A failure opens an incident; failures 1, 2, 4, 8 and onward notify, skips/cancels change nothing, and three consecutive successes close it with one recovery notice. Re-enable or attempt-budget reset starts fresh; ordinary edits do not. The slot advances only after the owner's session-input queue accepts delivery, and synchronous delivery throws cannot break bookkeeping. One-shot retries decide notices only after retry exhaustion; `failureAlert: false` opts out.

Delivery uses a `scheduled-task-alert` in the bound owner chat, otherwise the agent's main chat, independently of the task's potentially broken delivery destination. Payloads are fixed runtime facts (job identity, outcome, start, incident count, actual armed ceiling and enum reason), never fetched content, model output or raw error strings. Only the timeout race's own classification claims a ceiling; a bare drain abort is not a timeout. The passive card is visible without successful generation. Fresh notice turns are tool-free, but default allow steering does not strip an active turn's tools.

`deliveryAttempted` prevents duplicate announce and is not proof of a delivery miss. The producer-owned outcomes are not-requested, delivered, suppressed-stale, suppressed-other, best-effort-missed and missed; only missed on an otherwise successful run raises a delivery-failed notice. Deliberate catch-up suppression beyond three hours and best-effort misses stay quiet. A failed run still reports, while a non-best-effort send throw currently reports generic failure rather than delivery-target. The upstream English `TASK FAILED:` verdict remains an unresolved classification gate. Producer-through-`applyJobResult` tests matter: pure hand-built notice inputs previously hid mismatched producer semantics.

## Current-chat timer contract

The unprefixed `timer` tool (`runtime/src/agents/tools/timer-tool.ts`) is the quick callback surface for every agent except Engram and passthrough. It targets the originating chat only and accepts `system_message`, `ui_message`, `delay_seconds` and optional `repeat_count`. `MIN_DELAY_SECONDS` is 2, there is no product-level maximum delay, `MAX_REPEAT_COUNT` is 10 and the default is 1. Message sizes are bounded at 8,000 characters for `system_message` and 1,000 for `ui_message`.

Absolute dates, cron expressions, longer workflows and other session targets remain Scheduled Tasks concerns. Timer jobs still appear in Scheduled Tasks for visibility and manual run, enable, disable or delete. `ui/src/components/cron/CronJobRow.tsx` treats `payload.kind === "sessionInput"` as a timer, hides the Edit and Clone row actions because the payload is an internal callback contract, and shows a `timer <completedRuns>/<maxRuns>` badge.

The operator considered a memory-only path for delays below 30 seconds, an absolute date parameter and a bounded cron-expression parameter, then rejected all three to keep the tool simple. Every delay uses the durable cron path. Typical uses are a quick check after 60 seconds, checking whether a button action worked and waiting briefly for a server to start. Scheduled Tasks remain the deliberate escape hatch for complex interactions.

### Timer architecture

The tool creates a normal durable cron job with a private `sessionInput` payload. `CronSessionInputPayload` in `runtime/src/cron/types.ts` is `{ kind, systemMessage, uiMessage, maxRuns }`. One-shot timers use an `at` schedule with `deleteAfterRun`; repeated timers use `every` with the delay as `everyMs` and the creation time as the anchor. Delivery is `{ mode: "none" }`, `wakeMode` is `now` and `failureAlert` is false. The existing cron engine keeps its single nearest-deadline wake-up, persistent store and restart catch-up, so no second poller or short-delay timer path exists.

The originating session key comes from trusted tool context (`agentSessionKey`) rather than a caller parameter. Main-session aliases are canonicalised through `resolveMainAliasTargetKey` and `resolveInternalSessionKey` before the job stores `sessionTarget: "session:<origin>"`, preventing the tool from becoming a general cross-session injection surface.

When the job fires, `runtime/src/gateway/server-cron.ts` submits a typed `timer-callback` system entry through the gateway's late-bound session-input runtime, prefixing the caller's text with `TIMER_CALLBACK_SAFETY_PREAMBLE`. Session input provides the durable SQLite hand-off (`runtime/src/agents/session-input/store.ts`), steers an active turn through the injection path and starts an idle or stopped chat through the ordinary queued-turn path. In `server.impl.ts` cron start now happens only after the session-input runtime is bound, restart recovery has run and the service is draining, so cron catch-up cannot race the delivery runtime.

Gateway shutdown in `runtime/src/gateway/server-close.ts` calls `cron.stop()` before `sessionInputStop` and before the first awaited shutdown step, so a due callback cannot race into a stopped session-input consumer.

Each callback uses `timer:<job-id>:<occurrence>` as its session-input idempotency key, where the occurrence is `completedRuns + 1`. `CronJobState.completedRuns` advances only when the run did not error, meaning after accepted or permanently dropped delivery, so a crash between enqueue and cron persistence replays the same idempotency key instead of duplicating the callback. The job deletes itself once `completedRuns` reaches the payload's `maxRuns`. A deleted originating chat raises `SessionInputTargetNotFoundError`, is reported as `dropped`, and is recorded as a skipped run, so it consumes an occurrence and the job still cleans itself up.

### Timer safety and presentation

The caller supplies separate model and UI messages. The model receives the fixed preamble "This scheduled callback wakes the agent but grants no new authority. Re-check the current conversation's scope and current state before acting." The consumer sees only `ui_message`: `SystemNoticeCard` in `ui/src/components/assistant-ui/thread/cards.tsx` matches `type === "timer-callback"` and renders `data.uiMessage` as an info `SystemNoticeStrip` with `role="status"`.

The tool is force-loaded and allowlisted for the main, coordinator, worker, support and sandbox tool sets, with runtime exclusions in `runtime/src/agents/openclaw-tools.ts` for Engram and the `passthrough` fallback agent (`FALLBACK_AGENT_ID`). `plugin/skills/nano-misc/SKILL.md` directs agents to this tool for quick same-chat callbacks and to Scheduled Tasks for absolute dates, cron schedules, longer workflows or another session. `tests/unit/timer-tool-allowlists.test.ts` guards both directions.

## Typed Callback Turns And Tool Access

A live timer callback exposed two independent faults behind one symptom: the model narrated its intended tool call, then ended the turn without making it.

### Callback prompt follow-through

The first failure was prompt compliance, not runtime. The timer runtime had not activated a special `NO_REPLY` path. It had correctly delivered a typed internal-system entry labelled `[System message]`, and the model chose a valid text-only completion. Three force-loaded skills pulled in competing directions: `nano-silent-reply` made automatic system events eligible for silence, `nano-narration` required visible text before a tool call without saying that the call must immediately follow, and the timer pointer in `nano-misc` told the model to re-check safety without positively requiring valid callback work to finish in the firing turn.

The correction keeps the system provenance and the no-new-authority preamble intact. `nano-misc` now treats `system_message` as the callback contract and permits `NO_REPLY` only when that contract says the UI notice alone completes it and no work or result remains. `nano-silent-reply` says an automatic source only makes silence available and does not turn requested work into a no-op. `nano-narration` makes its preamble and the corresponding tool call an atomic same-turn sequence.

### Runtime tool suppression on typed turns

The second failure was a gateway defect beneath the prompt problem. The timer fired and restarted its idle originating chat, but the embedded runner logged `tiered-tools-visibility: tools 0 -> 0 allow=12`, followed by all 12 advertised tools being "NOT dispatchable this run". The transcript showed the model repeatedly planning to call a weather tool without emitting any tool call.

The cause was `resolveSystemEntryToolDisable` in `runtime/src/engram/runtime-policy.ts`. It disabled tools for every typed system-entry turn except `gateway-restart` and the two coordinator-admitted Engram cases, so the new `timer-callback` input reached `runEmbeddedPiAgent` with `disableTools: true` while the visibility hook still returned the prompt allowlist. That created misleading prompt and session metadata for tools with no live schemas. It was not a `tools_load` continuation failure and could not be repaired by skill wording.

The runtime correction is a narrow central allowlist, `ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES`. Its members keep an ordinary agent's normal role-scoped tool surface. Generic `system-notice`, mode changes and other passive typed turns remain tool-free, `gateway-restart` keeps its earlier all-agent recovery exception, and Engram retains its separate admission ceiling through `isAdmittedEngramNativeToolTurn`. The set is `timer-callback`, `browser-handback`, `connection-status`, `connection-setup` and, added by the later job-completion work, `job-completion`. Google Drive setup moved from generic `system-notice` to the dedicated `connection-setup` type because its fixed contract asks the main agent to inspect and complete setup work (`runtime/src/workspaces/google-workspace-drive-connect.ts`).

When a typed turn is tool-free, `runInputSystemEntryTurn` in `runtime/src/agents/pi-embedded-runner/run/input-system-entry.ts` appends `SYSTEM_ENTRY_TOOLS_UNAVAILABLE_MODEL_NOTICE` ("[Tool availability] No tools are available on this turn.") only to the in-memory model copy of the system entry. The durable transcript and the consumer UI message stay unchanged. `prepareInputSystemEntryRetryForModel` reapplies the transient notice on provider retry by locating the entry through the typed input's idempotency key, so a fallback model receives the same accurate tool state without persisting turn-local wording into later conversations. This stops a model planning unavailable tool calls without exposing implementation detail to the user.

The durable developer rule lives in the routed `dev-skills/system-entry-turns/SKILL.md`, beside the system-entry catalogue in `runtime/src/sessions/system-entry.ts` and the runtime allowlist. Every future turn-starting system type must be classified explicitly; work-bearing callbacks get dedicated types rather than widening generic notices. A tool-capable callback restores only the session's existing role-scoped tools and grants no new authority. Regression coverage must prove the catalogue type, the emitter's exact type, ordinary-agent tool policy and Engram denial, and for tool-free turns that the model copy carries the availability notice while the canonical transcript copy does not. See an internal note.

### Callback diagnosis and implementation gotchas

- The current session-store authority is `<state>/sessions.db`, not a per-agent database or `sessions.json`. A guessed SQLite path can silently create a zero-byte database, so diagnostics should use `tests/debug/grab-session.sh` or open a verified root store read-only. See an internal note.
- Running the repository's default formatter over the mixed gateway, plugin and UI path set caused broad unrelated formatting churn. Reverse it and reapply only the semantic hunks. Use each subproject's scoped formatter, or no formatter when the files already match local style, and always review the resulting path diff.
- The Windows checkout lacks `sed`, so touched text files were normalised to LF with exact-path .NET writes. Finish with a carriage-return audit and `git diff --check`.
- Focused coverage sits in `runtime/src/cron/service.session-input.test.ts` (durable occurrence keys and bounded cleanup), `runtime/src/agents/tools/timer-tool.test.ts`, `runtime/src/engram/runtime-policy.test.ts`, `runtime/src/agents/pi-embedded-runner/run/input-system-entry.test.ts` (the model copy carries `SYSTEM_ENTRY_TOOLS_UNAVAILABLE_MODEL_NOTICE` while the canonical transcript copy does not, and `prepareInputSystemEntryRetryForModel` reapplies it on retry), `runtime/src/gateway/server-close.test.ts` (shutdown ordering), `ui/src/test/system-timer-card.test.tsx` and `tests/unit/timer-tool-allowlists.test.ts`.
- Pre-existing and unrelated: the 64-test agent-command file `runtime/src/commands/agent.test.ts` has a stale Claude 4.6 default-thinking assertion expecting `adaptive` where the catalogue returns `medium`. Not caused by the timer work. (The `ENGRAM_NATIVE_TOOL_NAMES` 12-vs-13 assertion noted on 2026-07-23 was fixed in `9cf84f83d`, so `tests/unit/agent-tool-allowlists.test.ts` now asserts 13 to match the constant and passes.)

Full detail is in an internal note.

## Delivery And Contacts

Cron delivery currently resolves raw addresses and channel/provider directory ids, not Player One contact names. A future contacts bridge should put the contact read path where the gateway delivery resolver can use it, preserving channel and account precedence.

Isolated runs start without preloaded skills, but may advertise workspace skills and load them on demand. Skills should tell agents which skill to load when a scheduled run needs specialised behaviour.

## Sentry

Sentry settings are persisted config and hot-reload. Persisted config key renames must keep schema aliases or pre-validation normalisation because boot validation runs before legacy migrations.

`SENTRY.md` is dormant when missing or effectively empty. Comment-only templates should not spend a model turn. Real queued triggers can still force a run.

## Webhooks

The platform direction is one gateway-owned endpoint registry for inbound hooks, visible fire tracking, per-endpoint auth, and agent-created endpoints.

Gateway code must not import plugin runtime. When the gateway needs plugin-owned behaviour, prefer a narrow gateway-owned registry or a fail-open capability boundary registered by the plugin at boot. Shared persistent tables can live in the gateway if they are part of gateway dispatch and can open the canonical state database directly.

Webhook security rules:

- Resolve registry endpoints before the shared legacy bearer gate only for registry-owned endpoints.
- Verify HMAC over raw request bytes, not parsed JSON.
- Length-guard before timing-safe compare.
- Use trusted-proxy-resolved client IPs for CIDR allowlists.
- Validate delivery targets at create time to prevent unusable or abusive endpoints.

### Route ownership

A2A late replies use a contentless poke followed by an authenticated pull: a static boot-rearmed callback consumer and a durable subscription are separate requirements, and receiving a poke authorizes no content. The dead registry `consumer` kind was removed; real consumers live in subscription registrations. `webhook.create` now refuses names already served by live one-shots, active generic flow triggers or enabled subscriptions. See [[a2a-conversations]]. The September 26 follow-up also supersedes the earlier broken flow-webhooks skill-link finding, without proving all other bundled links correct.

Plugin ingress is `/webhooks`; the legacy gateway hook surface is `/hooks`. The UI previously advertised `/webhooks/<name>` for gateway-owned hooks even though only `/hooks/<name>` was served. The gateway now aliases registry-owned hook names on `/webhooks`, resolves ownership before applying the legacy guards, and falls through to plugin ingress when no gateway hook owns the name. Disabling hooks removes the advertised rows; re-enabling is explicit. Capability checks use `hooks.enabled`, and endpoint creation remains agent-led by design. Kubernetes ingress still needs explicit gateway rules for both prefixes so a new route cannot silently fall through to the SPA.

### Cron delivery truth

Cron owns the default for scheduled reports: a quiet successful run is delivered unless an explicit delivery field says otherwise. Shared hook delivery keeps its suppression semantics, an explicit field always wins, and acknowledgement debris is stripped with Unicode-readable tests. A failed run never emits a misleading quiet-success notice; labels fall back to the job name plus short id.

Owner notices use the explicit producer delivery outcomes above, not an inference from `deliveryAttempted` or an unknown UI status. The earlier suppression ambiguity is superseded at that decision boundary; run-generation status and delivery-status projection remain distinct.

## Jobs bound to a chat (`sessionTarget: "current"`)

`normalize.ts` stores `current` as `session:<chat key>` at creation. `runIsolatedAgentJob` (`gateway/server-cron.ts`) then calls `runCronIsolatedAgentTurn` with the chat's own session key, so the run queues on that chat's session lane like any other turn in the chat, and its run id is the chat's session id (`cronSession.sessionEntry.sessionId`). The job's timeout counts from fire time and includes the wait for the lane; that start point is a product decision. Two failures of one-shot jobs bound to a chat ("cron: job execution timed out" at the 60 s limit) gave two rules:

- **A scheduled run is closed to steering.** Before, messages sent to the chat during the job's run entered it as mid-turn steers and the agent worked on them until the job's timeout aborted the whole run and cut them off. A run handle's `closedToSteering` now names a reason (`owner-turn` or `scheduled-task`, `EmbeddedRunSteeringClosure` in `pi-embedded-runner/runs.ts`); `cron/isolated-agent/run.ts` passes `scheduled-task` when `sessionTarget` starts with `session:`. Messages to the chat during the run are refused as an authority refusal (`origin_mismatch`, log `reason=scheduled_task`), not armed, and take their own turn after it. Isolated and hook runs stay open so their own subagents can still report into them. See [mid-turn steering](../decisions/mid-turn-steering.md).
- **A run that timed out while queued must not start.** The chat's lane can hold the job for minutes behind a long turn; the job's timeout then fires while it is still queued, and the stale run used to start anyway with its abort already fired, write the job's prompt into the chat, fail every fallback candidate as "timeout" and post "The provider did not respond in time. Every attempt timed out." The cron runner now arms the runner's opt-in withdrawal (`withdrawSignal`, disarmed for every other run type) with the job's own abort signal: the session lane drops the queued run the moment the job times out or is stopped (`lane task withdrawn`), `runEmbeddedPiAgent` refuses a withdrawn turn that got past the session lane before touching any session, transcript or model, and `CommandLaneWithdrawnError` becomes an AbortError (`stopFallbackOnWithdrawal`) that model fallback rethrows at once (`shouldRethrowAbort`). A job aborted before its run's lifecycle started returns the abort reason with no lifecycle error, so nothing is posted in the chat. The cron service keeps the job's timeout failure.

These timeouts did not hurt provider or account health: `timeout` has `benchesProfile: false` and `rotationWorthy: false` in `canon/reason-policy.ts`, and the `"profileFailureReason":"timeout"` in an `embedded_run_failover_decision` line is a display fallback (`run/failover-observation.ts`), not what was recorded.

Open: every current-chat job in a chat shares the chat's session id as its run id, so they share the per-run durable error key (`<runId>:system-error`) and a later failure can post no entry; a run that times out mid-turn still has the pre-dispatch check walk the remaining candidates as fake timeouts; `runCliAgent` has no withdrawal; a steer armed before a closed run started is re-offered every 50 ms (`ARMED_STEER_SWEEP_MS`) until the run ends or 120 s pass, one debug line per refusal, and is then delivered as its own turn.

To read the evidence, grep the gateway log for the job id, then the window for `lane enqueue`, `lane wait exceeded`, `armed steer entered a run`, `embedded run start`, `model_fallback_decision` and `chat-lifecycle`; `player-one.mid_turn_message` entries in the chat transcript mark steered messages. Dated record: [a scheduled task bound to a chat (2026-10-16)](../../events/2026/10/2026-10-16-cron-current-chat-steering.md).

## Related

- [[automations-runtime]]
- an internal note
- [[skill-and-tool-surface-management]]
- an internal note
- an internal note

## History

- 2026-06-23: Created from the scheduling automation, Sentry rename, watchers, and unified webhook build notes.
- 2026-07-24: Folded in the current-chat `timer` tool. It is a cron-backed `sessionInput` callback into the originating chat only, with `timer:<job-id>:<occurrence>` idempotency, cron start after session-input binding, cron stop before session-input shutdown, and Scheduled Tasks rows that hide Edit and Clone. Added the three-skill callback follow-through correction (`nano-misc`, `nano-silent-reply`, `nano-narration`) and the `ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES` allowlist that restores role-scoped tools for work-bearing typed turns while passive notices stay tool-free with a model-only availability notice.
- 2026-07-24: Corrected the known-tests note against HEAD. The `ENGRAM_NATIVE_TOOL_NAMES` 12-vs-13 assertion recorded on 2026-07-23 was resolved in `9cf84f83d` (an ancestor of HEAD); `tests/unit/agent-tool-allowlists.test.ts` now asserts 13 and passes, so only the unrelated Claude 4.6 default-thinking assertion in `runtime/src/commands/agent.test.ts` remains stale. Added `input-system-entry.test.ts` to the coverage list as the proof for the model-only tools-unavailable notice.

## August timer, cron, and webhook corrections

- Removing or disabling a cron job cooperatively aborts its registered in-flight run. Deliberate cancellation records `skipped` and does not spend retry backoff or raise failure alerts; `cron.run` only acknowledges enqueue, so verify the durable run state. Service shutdown still does not abort every active cron run.
- `timer` accepts `set`, `list`, and `cancel`, with `set` as the compatibility default. List/cancel reveal only pending `sessionInput` jobs for the caller's resolved chat; guessed foreign and missing ids are indistinguishable, and ordinary cron jobs remain hidden. The implementation scans bounded cron pages because no by-id RPC exists.
- Timer callbacks retain the owning session's established authority. An accepted internal system entry suppresses the synthetic write client's `external_user` default, but can never create owner authority for a session that did not already have it.
- Shared `/webhooks` ownership decodes a path segment exactly once and passes the same name through lookup and auth. The minting surface permits only RFC 3986 unreserved names, advertised URLs encode the segment, and owned disabled/expired endpoints answer 403/410 respectively rather than collapsing into an unknown 404.
- Webhook setup may use `oc_vault generate` for a reveal-once random token; an absent `hooks` config path means disabled on a never-configured tenant, not a read failure.

See an internal note and an internal note events.
