import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { normalizeLegacySidekickKey, normalizeLegacySystemEntryType } from "../canon/legacy-names.js";
import { TELEPHONY_TRANSPORT } from "../voice/live-session-origin.js";

/**
 * System transcript entries.
 *
 * A "system entry" is a first-class, non-conversational event recorded in line
 * with the conversation: API errors, rate/usage limits, provider overload,
 * runtime restarts, compaction, model fallback, and generic notices. It is the
 * single, typed shape every such event flows through, so the model-context
 * adapter and UI can apply their explicit policies independently.
 *
 * Storage: a system entry is persisted as a normal `role: "user"` transcript
 * message (so it joins the parentId chain via SessionManager.appendMessage and
 * needs no new record type), carrying:
 *   - `provenance.kind = "internal_system"` so readers never treat it as an
 *     end-user instruction (mirrors the inter_session provenance mechanism);
 *   - `playerOneSystem: SystemEntryMeta` -- the typed metadata below.
 *
 * The stored text lives in the message content (prefixed with
 * SYSTEM_EVENT_TEXT_PREFIX). The model adapter rewrites entries as labelled
 * user-role context in transcript order. Selected keyed entries can opt into a
 * bounded model-context history while every occurrence remains durable in the
 * transcript.
 *
 * This module is pure (no IO) and has no runtime imports: types,
 * compatibility policy, validation, and the memory policy per type. The test
 * every transcript reader uses to tell an entry from somebody's words is in
 * `./system-entry-reader.ts`, kept apart so this catalogue stays a leaf.
 * The writer lives in `gateway/system-entry.ts`; the reader surfaces the meta
 * under `__playerOne.kind === "system"` in `gateway/session-utils.fs.ts`; the
 * wire adapter lives in `agents/system-message-context.ts`.
 */

/**
 * The classification of a system event. `type` is the extensibility axis: a new
 * event is a new value here. Adding one should not require touching readers,
 * the renderer, or the model adapter because they use the typed metadata rather
 * than guessing from the text.
 *
 * If a new type can start an agent turn through `InputSystemEntry`, also
 * classify its tool access in `engram/runtime-policy.ts`. Work-bearing
 * callbacks need an explicit type and allowlist entry; passive notices remain
 * tool-free by default.
 */
export const SYSTEM_ENTRY_TYPE_VALUES = [
  "api-error", // generic provider/API failure not covered by a sharper type
  "rate-limit", // 429 / rate limited
  "usage-limit", // periodic usage / quota exhausted
  // A Player One AI plan is running low: its tightest usage window passed the plan's warning share, told once per
  // window cycle (`agents/providers/player-one-plan-usage-notice.ts`). Also a turn waiting out an overloaded provider
  // (`agents/pi-embedded-runner/run/router-rest-wait.ts`). Passive: it never starts a turn. Runtime-written.
  "usage-notice",
  // Only in older chats: the chat carried on in a new harness session, with none of the earlier turns, because its own
  // could not be resumed. Nothing writes it now: such a session is held instead (`acp/runtime/resume-held.ts`).
  "harness-session-fresh",
  "overloaded", // provider temporarily overloaded (retryable)
  "billing", // out of credit / insufficient balance
  "auth", // auth / permission failure
  "timeout", // request timed out
  "context-overflow", // context window exceeded
  "inline-user-turn-rejected", // inline user text exceeded the runtime byte limit
  "audio-transcript-ready", // a large uploaded audio transcript was saved for agent processing
  // The runtime's note about the files on one inbound channel message (their
  // paths and types, and how to send media back), written immediately before
  // that message's turn. It used to be prefixed to the message itself, so the
  // web chat showed it as the sender's words. The files themselves ride the
  // message as its `<chat-attachments>` manifest, which is what the UI draws.
  // PASSIVE and hidden: it starts no turn and the UI renders no card for it.
  // Written by `auto-reply/reply/get-reply-run.ts`, owned by `media-note.ts`.
  "inbound-media",
  // The runtime's queued system events (`infra/system-events.ts`: a reaction,
  // a pin, a settings change, a cron reminder's text), drained when the next
  // turn starts and written immediately before it as `System: [time] ...`
  // lines. They used to be prefixed to the turn's message, so the transcript
  // stored them as the sender's words and the web chat drew the whole message
  // as a truncated system card. PASSIVE and hidden like `inbound-media`.
  // Written by `auto-reply/reply/get-reply-run.ts`, formatted by
  // `auto-reply/reply/session-system-events.ts`.
  "system-events",
  // A message carried a `user_prompt` answer marker that could not be verified
  // by its door, its sender or its prompt (private-repo/1p/plans/ui-cards/, DECISIONS 37).
  // Warn-only: written beside the message, which is still delivered. PASSIVE and
  // hidden like `inbound-media`. Owned by `agents/tools/user-prompt-verify.ts`.
  "user-prompt-answer-unverified",
  "transport", // econnreset / socket hang up / cloudflare html, etc.
  "run-incomplete", // run ended failed but no detailed error was captured (UI offers "continue")
  "model-fallback", // switched to a fallback model
  "account-failover", // user-pinned account hit a limit; a sibling in the same pool took over for this turn
  "model-refused", // requested model switch was rejected by the context-fit guard
  // The one line a coding harness's `/model` message gets in its chat: the pin
  // it set, the pin it read, or why not (`gateway/server-methods/chat-send-harness-model.ts`).
  // Passive: it never starts a turn.
  "harness-model",
  "compaction", // history compacted
  "compaction-warning", // context is approaching the platform-managed compaction trigger
  // Hidden pre-turn prompting the session to run its `pre-compaction` pinned
  // saves and confirm via `oc_subagents(action="compact")` before an
  // operator-requested compaction runs (`agents/pins/pre-compaction-check.ts`).
  "pre-compaction-check",
  // Hidden pre-turn prompting the session to run its `post-compaction` pinned
  // checks and call `pins(action="confirm")` before the waiting message enters
  // the context (`agents/pi-embedded-runner/run/post-compaction-check.ts`).
  "post-compaction-check",
  // The context first passed 60%, 80% or 90% of where compaction starts in this
  // generation (`agents/context-notices.ts`): the figures and the steps for that
  // mark. Never starts a turn: steered into a turn that goes on anyway, else
  // recorded for the next run (`session-input/passive-entry.ts`), so it needs
  // no tool classification. Never shown in chat; runtime-written only.
  "context-notice",
  "abort", // run interrupted
  "gateway-restart", // runtime went down / came back
  "gateway-restart-released", // the session's lead or the operator's chat released it from the restart-loop pause
  "mode-change", // a conversation mode was enabled or disabled
  // What the caller asked for on a Fast voice call, passed on by the voice
  // model with its `ask_agent` tool (`voice/fast-voice-tools.ts`): the turn it
  // starts is the agent doing that work, with the chat's tools, and its reply
  // is read back into the live call. Listed in
  // ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES.
  "voice-request",
  "team-chat-guidance", // hidden delivery guidance paired with an incoming teammate message
  "engram-session-context", // context and admitted work injected for an Engram turn
  // The trailing model context (surfaces, conversation mode, job counters, the
  // loop-break warning): volatile per-turn text kept out of the cached system
  // prompt. Written after the turn's input only when its text changed, and
  // persisted, so the next run replays the exact prefix the thinking and the
  // cache were bound to (#888). Hidden: the UI renders no card for it, the
  // user-turn merge never joins it, history limits do not count it as a turn,
  // and compaction leaves it out of the summariser's input. See
  // `agents/pi-embedded-runner/trailing-model-context.ts`. Cannot start a turn,
  // so it needs no `engram/runtime-policy.ts` tool classification.
  "agent-turn-context",
  // The full text of the files and texts pinned to a session (`sessions/session-pins.ts`),
  // each saying who pinned it, written before the session's first model call
  // and again after each compaction, read fresh each time. Treated like the
  // trailing context: hidden, never merged with the operator's message, not a
  // turn for history limits, left out of the summariser's input. See
  // `agents/pi-embedded-runner/run/attach-pinned-files.ts`. Cannot start a
  // turn, so it needs no tool classification.
  "pinned-files",
  // A manager stopped this session and the branch below it (arc): who, when,
  // and to do nothing more on the stopped work until the manager resumes it.
  // Queued behind the stopped run, so it is read at the session's next model
  // call. Reaches the model as its manager's words, like the pinned files:
  // no "[System message]" label and never the system role. Cannot start a
  // turn. See `agents/session-branch-halt.ts`.
  "manager-stop",
  // `worker_cancel` stopped this job worker: who cancelled it, why, and that
  // the task tools now refuse it (`agents/tools/jobs/worker-cancel-stop.ts`).
  // The runtime's own notice, so it keeps the "[System message]" label. Never
  // starts a turn: recorded behind the stopped run, or steered into a turn the
  // stop did not reach (`session-input/passive-entry.ts`), so it needs no tool
  // classification. Hidden from the chat; runtime-written only.
  "worker-cancelled",
  // A job resume revived this worker (`jobs/lifecycle/worker-resume-notice.ts`):
  // who resumed the job, that the stop before it is over, and that the task
  // tools take its calls again. Without it the transcript ended on the stop,
  // and a revived worker refused its coordinator (the dev host, 2026-11-11).
  // The runtime's own notice, like `worker-cancelled`, and written the same
  // way: it never starts a turn. Hidden from the chat; runtime-written only.
  "worker-resumed",
  // A manager moved this session to another manager (arc, `sessions/arc-move.ts`):
  // who it reports to now, its division and role, and that its task, pins and
  // todos stay. Joins a running turn at its next model call, or is recorded for
  // the next turn when none runs, and the move never waits on it. The runtime's
  // own notice, keeping the "[System message]" label. Never starts a turn.
  // Runtime-written only.
  "arc-moved",
  // A session below this one ended its work, was stopped, died or was closed
  // (arc: `agents/session-end-notice.ts`): which session, which of the four,
  // and whether it sent this session a message in that run. Written as a
  // line that starts no turn, or, when this session is still waiting on that
  // one, delivered as its input, which starts a turn with its ordinary tools
  // so it can look, resume or replace. Hidden from the chat. Delivered through
  // the session-input queue, so it is an inbound type, which only the
  // runtime's own callers can send, like `acp-progress` and `job-completion`;
  // it does not speak for a manager, so it is not runtime-written.
  "session-end",
  // This session took a position over (arc): the label an ended session held,
  // and what came with it from that session, its open todo items and its pins
  // among them, with what did not (`agents/team-chat/position-takeover.ts`).
  // Written once, before the start's first message, so it is read with that
  // message. The runtime's own notice: it never starts a turn, so it needs no
  // tool classification. Runtime-written only.
  "position-taken-over",
  "system-notice", // catch-all operator/system message
  "tool-guard", // a tool-failure guard stepped in (loop STOP / circuit-breaker abort / auto-load cap)
  "resource-pressure", // container memory pressure changed (resource monitor, #138)
  "disk-safeguard", // final-capacity disk latch stopped agent-owned work
  // An adapter/account connection changed state. Listed in
  // ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES because the OAuth and provider
  // callbacks that use it do expect the agent to carry on. Note that not every
  // emitter of this type starts a turn: the email channel's "not receiving"
  // notice is a passive append, for the same reason `fold-unindexed` is --
  // "fix the account's settings and save it" is an instruction only a person
  // can act on, and a turn for it was tool-free and useless on mai.
  "connection-status",
  "connection-setup", // a trusted connection setup workflow requested action in its chat
  "session-input-failed", // durable automatic input was dropped after bounded retries
  // A teammate message this session sent was dropped by its target's queue
  // after its retries (T-1206: a model outage outlasted them): which message,
  // to whom, why, and that it may be sent again. Delivered to the SENDER
  // through the session-input queue (`session-input/sender-notice.ts`), so it
  // is an inbound type; it starts a turn with the sender's ordinary tools,
  // listed in ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES, so it can resend.
  "team-chat-undelivered",
  "job-completion", // a delegated job finished and its originating chat should resume
  "job-cancelled", // a delegated job was cancelled and its originating chat should resume
  // A backup or import started by an agent chat completed, failed, needed
  // attention or was discarded (`backup/job-notice.ts`): sent once to the
  // starting chat so the agent can pick up without a waiting loop. A turn with
  // the chat's tools, listed in ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES. The
  // chat draws no card for it: the agent's reply is the report.
  "backup-job",
  // A copy of a Memory Space to another memory provider, started on a card in
  // this chat, ended (done or failed), or a restart cut it off
  // (`memory-providers/copy-report.ts`): the counts, the provider's refusals
  // and what to offer next. A turn with the chat's tools, listed in
  // ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES, so the agent reports in the
  // operator's words and can pick the copy up or connect the new space. The
  // chat draws no card for it: the agent's reply is the report.
  "memory-copy",
  // A job was cancelled and its coordinator and workers must stop. Absent from
  // ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES, so a turn STARTED by this entry
  // is tool-free. That is not a guarantee the agent cannot act: cancellation
  // delivers it with steerMode "interrupt", which joins an already-running turn
  // and keeps that turn's tools. Measured on mai (2026-08-16): an interrupted
  // worker made two more tool calls, an idle coordinator made none. Treat this
  // as an instruction to stop, never as a lock -- see dev-skills/system-entry-turns.
  "job-cancelled-stop",
  "timer-callback", // a scheduled callback injected into its originating chat
  // A lock this chat claimed came to it from the queue, timed out, was broken
  // by the operator, or the wait for it ran out (`locks/notice.ts`). A turn
  // with the chat's tools, delivered the way a timer callback is, so the agent
  // carries on, stops, or claims again; listed in
  // ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES. The chat draws nothing for it yet;
  // its data carries a short `uiMessage`, as a timer callback's does.
  "lock",
  // A run this chat started on another machine (a test runner) reported its
  // result to the one-use notice URL the chat minted (`run-notice/notice.ts`).
  // The words are the runtime's, from checked fields only. A turn with the
  // chat's tools, delivered the way a lock's grant is, so the agent carries on
  // with the work that waited for the run; listed in
  // ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES. The chat draws nothing for it yet;
  // its data carries a short `uiMessage`, as a lock notice's does.
  "run-result",
  // A gateway restart ended a coding harness's process tree while the harness
  // was between turns, and with it the background commands, monitors and
  // waits it had started (`gateway/harness-work-lost.ts`): nothing will report
  // them. A turn with the harness's tools, so it checks on what it was waiting
  // for and starts it again; listed in ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES.
  // Its data names the commands and carries a short `uiMessage`.
  "harness-work-lost",
  // A run ended with the session's journal showing waiting or blocked tasks
  // that nothing will wake (`gateway/open-wait-check.ts`): turned back to the
  // session once, so it names what it waits on or closes the task, and told to
  // its manager once if its next run ends with them still open. A turn with the
  // chat's tools, listed in ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES; its data
  // names the entries and tasks and carries a short `uiMessage`.
  "open-wait",
  // A worker session took on several distinct tasks or grew very large
  // (`gateway/worker-overload-check.ts`): sent once per threshold to the
  // worker's lead, never to division leads themselves. Listed in
  // ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES so the lead can start a fresh
  // worker or wind the current one down.
  "worker-overload",
  // What a session's named journal wait (`waitsOn`) waited on ended or arrived
  // (`gateway/wait-wakes.ts`, `gateway/journal-wait-wake.ts`): a watched
  // session died or was closed, another session changed or ended a watched
  // task, a wait time arrived, or a subscribed report landed. A turn with the
  // chat's tools, listed in ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES; its data
  // names the entry, task and wait and carries a short `uiMessage`.
  "wait-ended",
  // A scheduled task failed, timed out, lost its delivery path, or recovered
  // after a run of failures. Delivered as a turn into the owner's own chat so
  // the agent says it in their language; absent from
  // ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES because the owner decides what to
  // do about a broken schedule, not the agent.
  "scheduled-task-alert",
  "browser-handback", // a person returned a managed browser profile to the agent
  "browser-control-request", // an operator requested input control of a visible browser
  // A command approval was requested, resolved or completed. The requested and
  // resolved entries are passive transcript appends; the completion followup is
  // delivered back into the requesting chat so the agent can finish the work the
  // approval gate interrupted, which is why it is listed in
  // ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES.
  "exec-approval",
  // An agent confirmed a command of a confirm class itself (a recursive forced
  // delete) and it ran (agents/exec-confirm/record.ts, operator ruling
  // 2026-10-20). PASSIVE: it joins the running turn or is recorded with no
  // turn, and the chat shows it, with the agent's reason.
  "exec-confirmed",
  // An agent confirmed a call a tool would otherwise have refused as unusual (agents/confirm/record.ts, A-1126-37:
  // a workspace in another project first). PASSIVE: it joins the running turn or is recorded with no turn, and the
  // chat shows it, with the agent's reason.
  "agent-confirmed",
  // A Vault access request was raised or decided. The requested entry is
  // passive; the decision is delivered back into the requesting chat so the
  // agent can retry the operation the missing grant blocked, which is why it
  // is listed in ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES.
  "vault-approval",
  // An agent asked the operator for more access (private-repo/1p/plans/exec-approvals/
  // agent-permission-modes.md, section 9). The requested entry is the card's
  // alone (`cardOnly`); the answer is delivered back into the asking chat so
  // the agent carries on with the access or without it, which is why it is
  // listed in ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES.
  "permission-request",
  // "Sign in with GitHub" for GitHub Copilot, started from a chat (the providers tool's sign_in): the gateway shows
  // the operator GitHub's code and page on a card, so no agent writes them, then how the sign-in ended and as whom
  // (`gateway/server-methods/onboard-device-sign-in.ts`). PASSIVE: recorded with no turn; its text names no code.
  "provider-sign-in",
  // An operator request (operator_ask, operator_notify, a flow's ask) and the
  // chats it touches, `channels/operator/request-entries.ts`. The `sent` and
  // `routed` entries are passive appends to the channel's own conversation,
  // naming the chat a message came from and saying the operator's reply went
  // back there. The `answered` entry is delivered to the chat that asked, so
  // the agent carries on the work the answer was for, which is why it is
  // listed in ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES.
  "operator-request",
  "exec-event", // a background command changed state and its originating chat should resume
  "notification-event", // a device notification changed and its originating chat should resume
  "place-event", // the person arrived at or left a place their phone watches for this chat's agent
  // A Sidekick computer changed access mode. Passive: it is written into the
  // sessions that used that computer recently so the next turn plans against
  // the mode the computer is in now, and it starts no turn of its own -- a
  // person flipping the tray menu is not asking the agent for anything.
  "sidekick-mode-changed",
  "cli-watchdog", // a CLI-backed run stalled and its originating chat should recover
  "acp-progress", // an ACP child emitted progress or completed and its parent chat should resume
  "tool-call-recovery", // retry a provider-rejected malformed tool call through a fresh turn
  "prepared-agent-attachment", // bounded untrusted source staged for a prepared worker turn
  "prepared-agent-task", // trusted bounded instructions that start a prepared worker turn
  "prepared-agent-result", // completed hidden worker result resumes the originating chat
  "onboarding-kickoff", // start or recover the fixed first-run onboarding chat
  "storage-cleanup-requested", // the operator asked, from Resources, for a guided storage cleanup
  // Fold could not index some of a source's files and the count went UP since
  // the last notice. One line, once per source per rise, and PASSIVE: it is
  // appended to the operator's main chat and starts no turn, the same shape as
  // `sidekick-mode-changed`. It used to be delivered as a turn, and on mai
  // (2026-09-12) that turn was tool-free nine times running -- the agent could
  // only reply that it could do nothing, and every notice was followed by
  // `steer batch failed ... reason=no_active_run`. The reader is the OPERATOR,
  // who asks for the fix in their own words and gets an ordinary turn with
  // ordinary tools, with this line already in its context.
  "fold-unindexed",
  // A peer instance asked to use one of this instance's published agents, and a
  // human has to decide. PASSIVE, for the reason `fold-unindexed` is: the only
  // way to approve is to type a code the other person read out, which no turn
  // can do, so a turn here could only ever report that the agent can do
  // nothing. The entry carries the request id and the safe facts; the code is
  // never in it, and the authenticated UI fetches and submits secrets directly.
  "a2a-pair-requested",
  // A pairing was approved, on either side. Passive and durable: which peer may
  // use which agent is a fact the rest of the session should have, and a fact
  // like that is an entry rather than system-prompt text.
  "a2a-pair-approved",
  // A grant ended. Passive. Revocation stops new access and outbound delivery;
  // it cannot retract what the peer already received, and the entry says so
  // rather than implying a recall.
  "a2a-pair-revoked",
  // What became of one A2A message, which is more than the name says. It began
  // as the terminal case -- an outbound send that ran out of its bounded
  // retries, or an accepted inbound message that could not reach its chat --
  // and chunk C gave it the three states that precede or replace that one,
  // carried in `data.a2aDelivery`: `pending` (it left and has not been
  // confirmed), `unknown` (reconciliation could not establish what happened),
  // `failed`, `recovered` (it arrived after all). The name is kept because it
  // is written into durable transcripts and renaming it would rewrite the
  // meaning of rows already on disk. `a2a/conversation/delivery-state.ts` is
  // the one writer. PASSIVE, and modelled on `session-input-failed`, which is
  // the same fact one layer down. Appended, never delivered: a notice that woke
  // the agent would be inviting it to retry a send the runtime is already
  // reconciling.
  "a2a-delivery-failed",
  // A file crossed, or failed to cross, an A2A connection. Owned here by section
  // 02 so this file is touched once for the feature; emitted by section 03, which
  // owns transfer. Passive by default -- a transfer has many fragments and
  // receipts and none of them is news for an agent -- and delivered only for a
  // TERMINAL outcome the agent is genuinely waiting on.
  "a2a-transfer",
  // A message the agent sent to the other installation AFTER their request had
  // ended, which this instance could not announce: every try at the importer's
  // poke address failed. Not a loss -- the message is a finished task in the
  // store and the importer collects everything outstanding on its next pull --
  // so this is the missing SIGNAL and nothing else. Without it the shared chat
  // shows the outgoing row with nothing beside it while the agent has already
  // said it was done. Passive, like the two above: there is no retry to start
  // and nothing for a person to decide, and a turn here could only invite the
  // agent to re-send what is already on its way.
  "a2a-undelivered",
  // Somebody from another installation joined this hosted chat with an invite
  // (the team room, `a2a/invites/join-host.ts`). One line in the chat, naming
  // the contact they are here. PASSIVE: joining is not speaking, so nobody is
  // woken; the agent reads it with the joiner's first message.
  "a2a-chat-joined",
  // What the person did with the tabs beside the chat (private-repo/1p/plans/panels/): opened,
  // closed or switched tabs, merged over a short window. PASSIVE, and never a
  // turn: it joins a running turn at its next steering boundary, or is recorded
  // with no turn (`agents/session-input/passive-entry.ts`). Hidden from the
  // chat; the agent reads it as information about the person's screen.
  "panel-event",
  // The person changed fields on an open card since the agent last saw them (private-repo task
  // card-edits-reach-the-agent): which card and which fields, never the values. PASSIVE, never a turn, delivered as
  // panel-event is; hidden from the chat; only the latest per card reaches the model (rollup by card).
  "card-edit",
  // Sharing (private-repo/1p/plans/shared-documents/ D5). A member's send arrived or was
  // refused: model-only, silent, and never a turn on its own (files-and-wake
  // writes it). Every member is labelled a foreign agent in its text.
  "share-announcement",
  // Wake now, and the one join wake: a typed turn with the chat's tools that
  // the person (or their approval of the join) asked for. Drawn as nothing; an
  // Always wake is a member's own `remote_peer` input, never this type.
  "share-wake",
  // A join request on a share this chat owns: a passive card the UI folds by
  // its request id, answered only by a person (D6). Card-only for the model.
  "share-request",
  // A share's lifecycle in this chat (created, joined, a member left, ended,
  // a link rotated): the one visible strip a person reads. Passive.
  "share-notice",
  // The first entry of a chat brought in from another assistant (ChatGPT,
  // Claude, ...) by `import_conversations`: which product it came from, and
  // that the replies before it were that product's, not this agent's. Passive,
  // runtime-written: a forged one would disown a chat's real history. Owned by
  // `backup/conversations/conversation-transcript.ts`.
  "chat-import",
] as const;

export type SystemEntryType = (typeof SYSTEM_ENTRY_TYPE_VALUES)[number];

/**
 * Entries only the runtime writes, from state it holds, and that speak for a
 * session's manager: never accepted from a caller as an inbound system entry
 * (the agent RPC's `inputSystemEntry`, a queued session input). Accepted, a
 * caller could forge a manager's directive or its stop (arc lane F review,
 * finding 5).
 */
export const RUNTIME_WRITTEN_SYSTEM_ENTRY_TYPES = [
  "pinned-files",
  "manager-stop",
  // The branch scan counts the marks a session was given from these entries,
  // so a forged one would silence the real ones (re-check R7).
  "context-notice",
  // Hidden pre-turn for operator-initiated pre-compaction pinned saves; only the runtime writes it.
  "pre-compaction-check",
  // Hidden pre-turn for the after-compaction check hold; only the runner writes it.
  "post-compaction-check",
  "chat-import",
  // Says a worker was cancelled and its task tools refuse it; only the cancel writes it.
  "worker-cancelled",
  // Says that stop is over and the task tools work again; only the job resume writes it.
  "worker-resumed",
  // Names the session's new manager; a forged one would send its work to a stranger.
  "arc-moved",
  // Says what a position's last holder passed on; forged, it would tell a session it holds what it does not.
  "position-taken-over",
  // Says how much of a Player One AI plan is used; only the runtime reads the usage it reports.
  "usage-notice",
] as const satisfies readonly SystemEntryType[];

/** The types a caller may send in. */
export const INBOUND_SYSTEM_ENTRY_TYPE_VALUES: readonly SystemEntryType[] = SYSTEM_ENTRY_TYPE_VALUES.filter(
  (type) => !(RUNTIME_WRITTEN_SYSTEM_ENTRY_TYPES as readonly string[]).includes(type),
);

/**
 * The entries that say a run was refused or ended in failure: a provider or
 * limit error, the card a turn with no model to run on writes, and a switch the
 * context-fit guard refused. They are the only reason a turn that never
 * answered left a trace, so a reader of the conversation as text (`chat_read`,
 * the harness inbox) shows them beside the messages, where every other typed
 * entry stays out of it. The UI draws the same set as its error card
 * (`SYSTEM_ERROR_TYPES` in `ui/src/components/assistant-ui/thread/cards.tsx`).
 */
export const RUN_REFUSAL_SYSTEM_ENTRY_TYPES = [
  "api-error",
  "rate-limit",
  "usage-limit",
  "overloaded",
  "billing",
  "auth",
  "timeout",
  "context-overflow",
  "transport",
  "run-incomplete",
  "model-refused",
  "inline-user-turn-rejected",
] as const satisfies readonly SystemEntryType[];

export const SYSTEM_SEVERITY_VALUES = ["info", "warn", "error"] as const;
export type SystemSeverity = (typeof SYSTEM_SEVERITY_VALUES)[number];

/**
 * A typed system entry used as the input for an internal agent turn. The
 * idempotency key is required at this boundary so a repeated internal request
 * can be discarded before it reaches the provider.
 */
export type InputSystemEntry = {
  type: SystemEntryType;
  text: string;
  severity?: SystemSeverity;
  rollupKey?: string;
  modelContextLimit?: number;
  data?: Record<string, unknown>;
  idempotencyKey: string;
};

/**
 * A typed entry that travels WITH an ordinary inbound turn rather than starting
 * one: model-only context about that message (`inbound-media`) or the system
 * events queued since the last turn (`system-events`), written into the
 * transcript immediately before the turn's own input. The runner scopes the
 * idempotency key to its run, so a retried attempt writes it once.
 */
export type InboundSystemEntry = Pick<InputSystemEntry, "type" | "text" | "data" | "idempotencyKey">;

/**
 * The typed metadata stored on a system entry under `message.playerOneSystem`
 * and surfaced on read under `message.__playerOne.system`.
 */
export type SystemEntryMeta = {
  type: SystemEntryType;
  severity: SystemSeverity;
  /**
   * Legacy forwarding flag retained for transcript and plugin compatibility.
   * It never suppresses an entry, including old records that stored this as
   * false. The model adapter may separately roll up superseded keyed entries.
   */
  forwardToModel: boolean;
  /**
   * Grouping key for related events (e.g. "anthropic:rate-limit"). This does not
   * activate model-context rollup by itself; `modelContextLimit` is the opt-in.
   */
  rollupKey?: string;
  /**
   * Maximum number of entries with this `rollupKey` to include in model context.
   * The durable transcript is never rewritten. Must be a positive safe integer.
   */
  modelContextLimit?: number;
  /**
   * Open key-value store for miscellaneous per-event context: provider, model,
   * httpStatus, retryAfter, rawError, fallbackTo, counts, etc. Deliberately
   * untyped so new facts never require a schema change. Keep it
   * JSON-serializable and modest in size -- it lands in the transcript.
   */
  data?: Record<string, unknown>;
};

/** Compatibility shape for callers of the former per-type forwarding policy. */
export type SystemForwardingPolicy = {
  /** The legacy per-entry flag stays true; the central adapter owns filtering. */
  forwardToModel: boolean;
};

/**
 * Compatibility API for existing callers. Per-emitter forwarding flags no
 * longer control model visibility; the central adapter applies roll-up and the
 * narrow widget-mirrored duplicate policy.
 */
export function systemForwardingPolicy(_type: SystemEntryType): SystemForwardingPolicy {
  return { forwardToModel: true };
}

/** Prefix retained in stored transcript content for compatibility and UI conversion. */
export const SYSTEM_EVENT_TEXT_PREFIX = "[system]";

/** Provenance stamped on every system entry. */
export const SYSTEM_ENTRY_PROVENANCE = { kind: "internal_system" as const };

/** Build the stored message content for a system entry: "[system] <text>". */
export function formatSystemEntryText(text: string): string {
  const trimmed = text.trim();
  return trimmed.startsWith(SYSTEM_EVENT_TEXT_PREFIX) ? trimmed : `${SYSTEM_EVENT_TEXT_PREFIX} ${trimmed}`;
}

export type SystemEntryAgentMessage = AgentMessage & {
  role: "user";
  content: string;
  timestamp: number;
  provenance: typeof SYSTEM_ENTRY_PROVENANCE;
  playerOneSystem: SystemEntryMeta;
  idempotencyKey?: string;
};

/**
 * Build the canonical provider-legal message shape for a typed system entry.
 * A caller can append this through an existing live SessionManager without
 * opening a competing writer on the same parent chain.
 */
export function buildSystemEntryMessage(params: {
  type: SystemEntryType;
  text: string;
  severity?: SystemSeverity;
  rollupKey?: string;
  modelContextLimit?: number;
  data?: Record<string, unknown>;
  idempotencyKey?: string;
  now?: number;
}): SystemEntryAgentMessage {
  const meta: SystemEntryMeta = {
    type: params.type,
    severity: params.severity ?? "info",
    forwardToModel: systemForwardingPolicy(params.type).forwardToModel,
    ...(params.rollupKey ? { rollupKey: params.rollupKey } : {}),
    ...(params.modelContextLimit !== undefined ? { modelContextLimit: params.modelContextLimit } : {}),
    ...(params.data ? { data: params.data } : {}),
  };
  return {
    role: "user",
    content: formatSystemEntryText(params.text),
    timestamp: params.now ?? Date.now(),
    provenance: SYSTEM_ENTRY_PROVENANCE,
    playerOneSystem: meta,
    ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
  } as SystemEntryAgentMessage;
}

function isSystemEntryType(value: unknown): value is SystemEntryType {
  return typeof value === "string" && (SYSTEM_ENTRY_TYPE_VALUES as readonly string[]).includes(value);
}

function isSystemSeverity(value: unknown): value is SystemSeverity {
  return typeof value === "string" && (SYSTEM_SEVERITY_VALUES as readonly string[]).includes(value);
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function mapOptional(value: string | undefined, map: (value: string) => string): string | undefined {
  return value === undefined ? undefined : map(value);
}

function normalizeModelContextLimit(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * Validate and normalize a raw `playerOneSystem` value read off a transcript
 * message. Returns undefined if it is not a well-formed system entry, so an
 * unrecognized or malformed value is simply ignored (treated as a normal
 * message) rather than crashing a reader. Mirrors normalizeInputProvenance.
 */
export function normalizeSystemEntryMeta(value: unknown): SystemEntryMeta | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  // An older build stored the Sidekick line type and rollup keys under their
  // old names; read them as the new ones.
  const type = typeof record.type === "string" ? normalizeLegacySystemEntryType(record.type) : record.type;
  if (!isSystemEntryType(type)) {
    return undefined;
  }
  const severity = isSystemSeverity(record.severity) ? record.severity : "info";
  const data =
    record.data && typeof record.data === "object" && !Array.isArray(record.data)
      ? (record.data as Record<string, unknown>)
      : undefined;
  const modelContextLimit = normalizeModelContextLimit(record.modelContextLimit);
  return {
    type,
    severity,
    // Old transcripts can contain false. Upgrade those records at read time so
    // the forwarding flag never suppresses an entry; keyed rollup is separate.
    forwardToModel: true,
    rollupKey: mapOptional(normalizeOptionalString(record.rollupKey), normalizeLegacySidekickKey),
    ...(modelContextLimit !== undefined ? { modelContextLimit } : {}),
    ...(data ? { data } : {}),
  };
}

export type SystemEntryMemoryPolicy = "keep" | "omit";

/**
 * Whether an entry goes with a chat when the chat is remembered or summarised
 * outside itself: the memory index, the session-memory hook, `session_digest`
 * and a reminder's recent context. Each of them labels a kept entry
 * `System:<type>`. None labels an entry as the operator's or counts it as a
 * turn, whichever way it is classified here.
 *
 * `keep` is for a durable fact, one a later reader could still act on.
 * `omit` is for the rest: model-only context that is rewritten whenever it
 * changes (the trailing context above all), a run's errors and recoveries,
 * which were true only at the time, and the chatter an approval or a hand-off
 * makes on its way to work that is remembered in its own right.
 *
 * Every type is classified, so a new one cannot reach a memory unexamined.
 */
export const SYSTEM_ENTRY_MEMORY_POLICY = {
  // Durable facts.
  "mode-change": "keep", // which conversation mode is on
  "voice-request": "keep", // what the operator asked for on a Fast voice call
  "sidekick-mode-changed": "keep", // the access a Sidekick computer grants
  "connection-status": "keep", // an account connected, or stopped working
  "job-completion": "keep", // a delegated job's outcome and summary
  "job-cancelled": "keep", // a delegated job was cancelled
  "backup-job": "keep", // how an agent-started backup or import ended
  "memory-copy": "keep", // how a migration of a Memory Space to another provider ended
  "timer-callback": "keep", // what a scheduled callback asked for
  lock: "omit", // a lock changed hands; the locks table is the record
  "run-result": "omit", // a run reported back; its log is the record
  "harness-work-lost": "omit", // a restart ended a harness's background work; it was told once
  "open-wait": "omit", // open waits nothing will wake; the journal is the record
  "worker-overload": "omit", // advisory nudge to a worker's lead; session row holds the fill and mark
  "wait-ended": "omit", // a named wait's subject ended or arrived; the journal is the record
  "operator-request": "keep", // the operator's answer, and the chat it went to
  "a2a-pair-approved": "keep", // which peer may use which agent
  "a2a-pair-revoked": "keep",
  "a2a-chat-joined": "keep", // who from another installation joined
  "audio-transcript-ready": "keep", // where a recording's transcript was saved
  "exec-confirmed": "keep", // what a confirmed delete removed, and why
  "agent-confirmed": "keep", // what an agent confirmed reaching, and why
  "system-events": "keep", // what happened around the chat; reached memory before, as the sender's words
  "prepared-agent-task": "keep", // a worker's task
  "prepared-agent-result": "keep", // a worker's result
  // Model-only context, rewritten as it changes.
  "agent-turn-context": "omit",
  "pinned-files": "omit", // the files are the record; a copy is written again after every compaction
  "manager-stop": "omit", // about this session's work, not the world; the stop's record is the session row
  "worker-cancelled": "omit", // the stop order; the record is the worker ledger's row
  "worker-resumed": "omit", // the end of that stop; the record is the same row
  "arc-moved": "omit", // about this session's place; the record is its row
  "session-end": "omit", // a session below ended; the record is the journal's lifecycle event
  "position-taken-over": "omit", // about this session's place; the record is the session rows
  "team-chat-guidance": "omit",
  "inbound-media": "omit", // the files are in the message's own manifest
  "user-prompt-answer-unverified": "omit", // a warning about one message, true only for that turn
  "engram-session-context": "omit",
  // A run's weather: true only at the time.
  "api-error": "omit",
  "rate-limit": "omit",
  "usage-limit": "omit",
  "usage-notice": "omit",
  "harness-session-fresh": "omit",
  overloaded: "omit",
  billing: "omit",
  auth: "omit",
  timeout: "omit",
  "context-overflow": "omit",
  "inline-user-turn-rejected": "omit",
  transport: "omit",
  "run-incomplete": "omit",
  "model-fallback": "omit",
  "account-failover": "omit",
  "model-refused": "omit",
  "harness-model": "omit",
  abort: "omit",
  "gateway-restart": "omit",
  "gateway-restart-released": "omit",
  compaction: "omit",
  "compaction-warning": "omit",
  "pre-compaction-check": "omit",
  "post-compaction-check": "omit",
  "context-notice": "omit",
  "tool-guard": "omit",
  "tool-call-recovery": "omit",
  "cli-watchdog": "omit",
  "acp-progress": "omit",
  "session-input-failed": "omit",
  "team-chat-undelivered": "omit", // a sent message was dropped; the sender resends or not
  "resource-pressure": "omit",
  "disk-safeguard": "omit",
  "fold-unindexed": "omit",
  "scheduled-task-alert": "omit",
  // The catch-all notice: voice call events, store and provider config alerts.
  "system-notice": "omit",
  // Steps on the way to work that is remembered in its own right.
  "job-cancelled-stop": "omit", // the stop order; the fact is job-cancelled
  "exec-approval": "omit",
  "vault-approval": "omit",
  "permission-request": "omit",
  "provider-sign-in": "omit", // the account row is the record
  "connection-setup": "omit",
  "exec-event": "omit",
  "notification-event": "omit",
  "place-event": "omit", // where the person was then; the watched place is the phone's state
  "browser-handback": "omit",
  "browser-control-request": "omit",
  "prepared-agent-attachment": "omit", // untrusted source material, not a fact
  "onboarding-kickoff": "omit",
  "storage-cleanup-requested": "omit",
  "a2a-pair-requested": "omit", // superseded by approved or revoked
  "a2a-delivery-failed": "omit",
  "a2a-transfer": "omit",
  "a2a-undelivered": "omit",
  "panel-event": "omit", // what was on screen then; the tabs themselves are stored state
  "card-edit": "omit", // what was being typed then; the card and its answer are the record
  "share-announcement": "omit", // a foreign agent's send; the copy itself is the state
  "share-wake": "omit",
  "share-request": "omit", // the request row is the record
  "share-notice": "omit", // the share rows are the record
  "chat-import": "keep", // where the chat came from, and whose the earlier replies were
} as const satisfies Record<SystemEntryType, SystemEntryMemoryPolicy>;

/**
 * The memory policy for a type as a transcript row names it: undefined for a
 * type this catalogue does not know, which a memory treats as `omit`.
 */
export function systemEntryMemoryPolicy(type: string | undefined): SystemEntryMemoryPolicy | undefined {
  return isSystemEntryType(type) ? SYSTEM_ENTRY_MEMORY_POLICY[type] : undefined;
}

export type SystemEntryModelRole = "system" | "user";

/**
 * The role an entry may go out in, where a provider knows a system role inside a conversation (Anthropic's,
 * `extensions/anthropic/stream.ts`). Every entry is labelled `[System message]` in its own text either way.
 *
 * `system` is for words the model may take as the runtime's: fixed sentences around facts the runtime measured or
 * chose itself, and the runtime's own orders and rules, which may name a session, a job or a pinned text by what the
 * operator's agents called it.
 * `user` is for the rest: any entry whose text can carry what somebody else wrote, whoever it is and however it is
 * quoted. What an entry says is not worth less for it; it is only never given with the runtime's own weight.
 *
 * Every type is declared, so a new one cannot go out in the system role unexamined. When in doubt, `user`.
 */
export const SYSTEM_ENTRY_ROLE_POLICY = {
  // The runtime's own words.
  "run-incomplete": "system",
  "inline-user-turn-rejected": "system", // a size limit, in byte counts
  "user-prompt-answer-unverified": "system", // a warning about the message after it
  "harness-model": "system", // which model a harness chat is pinned to
  abort: "system", // a run was stopped, and by which kind of stop
  "tool-guard": "system", // a guard stepped in after failed tool calls
  "tool-call-recovery": "system",
  "cli-watchdog": "system",
  "session-input-failed": "system",
  "disk-safeguard": "system", // the disk is full, and what may still be done
  "connection-setup": "system",
  "browser-handback": "system",
  "browser-control-request": "system",
  "a2a-undelivered": "system",
  // The runtime's orders and rules.
  "agent-turn-context": "system", // its `rules` part alone (`systemEntryModelRole`)
  "mode-change": "system", // how to act while the mode is on; `user` for a phone call (`systemEntryModelRole`)
  "team-chat-guidance": "system", // how to answer a teammate
  "context-notice": "system", // how full the context is, and what to do about it
  compaction: "system",
  "compaction-warning": "system",
  "pre-compaction-check": "system",
  "post-compaction-check": "system",
  "worker-cancelled": "system", // a stop
  "worker-resumed": "system", // the end of that stop, so it weighs what the stop did
  "job-cancelled-stop": "system", // a stop
  // Somebody outside chose words in it: a share, another installation, a phone, a website, a program's output, a file.
  "share-announcement": "user",
  "share-wake": "user",
  "share-request": "user",
  "share-notice": "user",
  "a2a-chat-joined": "user",
  "a2a-delivery-failed": "user",
  "a2a-transfer": "user",
  "a2a-pair-requested": "user",
  "a2a-pair-approved": "user",
  "a2a-pair-revoked": "user",
  "notification-event": "user",
  "place-event": "user",
  "exec-event": "user",
  "exec-approval": "user",
  "run-result": "user",
  "panel-event": "user",
  "inbound-media": "user",
  "system-events": "user",
  "system-notice": "user",
  "prepared-agent-attachment": "user",
  "prepared-agent-result": "user",
  "audio-transcript-ready": "user",
  "voice-request": "user",
  "chat-import": "user",
  "acp-progress": "user",
  "sidekick-mode-changed": "user",
  // A provider's or a service's own error text or names.
  "api-error": "user",
  "rate-limit": "user",
  "usage-limit": "user",
  "usage-notice": "user",
  overloaded: "user",
  billing: "user",
  auth: "user",
  timeout: "user",
  "context-overflow": "user",
  transport: "user",
  "model-fallback": "user",
  "account-failover": "user",
  "model-refused": "user",
  "connection-status": "user",
  "provider-sign-in": "user",
  "backup-job": "user",
  "memory-copy": "user",
  "gateway-restart": "user",
  // Whoever speaks through it is a manager, and never with the operator's authority.
  "pinned-files": "user",
  "manager-stop": "user",
  "gateway-restart-released": "user",
  // It quotes the operator, or what an agent, a job or a flow of theirs wrote, which can repeat anybody.
  "harness-session-fresh": "user",
  "engram-session-context": "user",
  "arc-moved": "user",
  "session-end": "user",
  "position-taken-over": "user",
  "resource-pressure": "user",
  "team-chat-undelivered": "user",
  "job-completion": "user",
  "job-cancelled": "user",
  "timer-callback": "user",
  lock: "user",
  "harness-work-lost": "user",
  "open-wait": "user",
  "worker-overload": "user",
  "wait-ended": "user",
  "scheduled-task-alert": "user",
  "exec-confirmed": "user",
  "agent-confirmed": "user",
  "vault-approval": "user",
  "permission-request": "user",
  "operator-request": "user",
  "prepared-agent-task": "user",
  "onboarding-kickoff": "user",
  "storage-cleanup-requested": "user",
  "fold-unindexed": "user",
  "card-edit": "user",
} as const satisfies Record<SystemEntryType, SystemEntryModelRole>;

/**
 * The two parts of a turn's own context (`agent-turn-context`), each an entry of its own, named in its `data.part`:
 * the runtime's rules, and what quotes somebody (tab titles, a share's names, questions, file names, a job's files).
 */
export type AgentTurnContextPart = "rules" | "quoted";

/** The part a turn-context entry holds; undefined for one written before there were two, which can hold both. */
export function agentTurnContextPart(meta: Pick<SystemEntryMeta, "data">): AgentTurnContextPart | undefined {
  const part = meta.data?.part;
  return part === "rules" || part === "quoted" ? part : undefined;
}

/** The role this entry may go out in: its type's, but for the two types whose entries differ. */
export function systemEntryModelRole(meta: Pick<SystemEntryMeta, "type" | "data">): SystemEntryModelRole {
  // A phone call's entry names the caller by the number the phone provider passed on.
  if (meta.type === "mode-change" && meta.data?.transport === TELEPHONY_TRANSPORT) {
    return "user";
  }
  if (meta.type === "agent-turn-context" && agentTurnContextPart(meta) !== "rules") {
    return "user";
  }
  return SYSTEM_ENTRY_ROLE_POLICY[meta.type];
}
