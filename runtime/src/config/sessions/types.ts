import crypto from "node:crypto";
import type { Skill } from "@earendil-works/pi-coding-agent/core/skills";
import type { PlaceRef } from "../../acp/harness-client/place/types.js";
import type { HaltedInput } from "../../agents/halted-inputs.js";
import type { HaltedWake } from "../../agents/session-wakes.js";
import type { HarnessId } from "../../canon/harnesses/types.js";
import type { MachineSignInProvider } from "../../canon/machine-sign-in.js";
import type { ChatType } from "../../channels/chat-type.js";
import type { ChannelId } from "../../channels/plugins/types.js";
import type { TeamChatDisplayMode } from "../../infra/team-chat-display.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import type { ScheduledJobMakers } from "../../sessions/turn-scheduled-jobs.js";
import type { DeliveryContext } from "../../utils/delivery-context.js";
import type { HarnessKeyRef } from "../../vault/harness-key-refs.js";
import type { CompactionSettings } from "../compaction-settings.js";
import type { RoutingPredicate } from "../types.model-routing.js";
import type { TtsAutoMode } from "../types.tts.js";
import { fastModeAfterReset } from "./chat-fast-mode.js";

/**
 * Player One-owned session metadata version. This is separate from Pi's transcript
 * format version. It is stamped only when a new conversation identity is
 * created; an absent value permanently identifies a legacy session.
 */
export const CURRENT_PLAYER_ONE_SESSION_VERSION = 1;

export type SessionScope = "per-sender" | "global";

export type SessionChannelId = ChannelId | "webchat";

export type SessionChatType = ChatType;

export type SessionOrigin = {
  label?: string;
  provider?: string;
  surface?: string;
  chatType?: SessionChatType;
  from?: string;
  to?: string;
  accountId?: string;
  threadId?: string | number;
};

export type SessionAcpIdentitySource = "ensure" | "status" | "event";

export type SessionAcpIdentityState = "pending" | "resolved";

/**
 * Bookkeeping for the gateway's startup identity reconcile sweep. Absent until
 * a sweep fails to resolve the identity, and cleared the moment the identity
 * resolves. `abandonedAt` is the terminal marker: later sweeps skip the session
 * entirely rather than re-spawning a runtime for it every boot. The identity
 * itself stays `pending`, so a real turn still resolves the session normally.
 */
export type SessionAcpIdentityReconcile = {
  /** Consecutive startup sweeps that failed to resolve this identity. */
  attempts: number;
  /** Reason code of the most recent failure. */
  lastReason: string;
  /** Timestamp (ms) of the most recent failed sweep. */
  lastAttemptAt: number;
  /** Timestamp (ms) of the first failed sweep in the current run of failures. */
  firstFailedAt: number;
  /** Timestamp (ms) at which the sweep gave up on this identity. */
  abandonedAt?: number;
};

export type SessionAcpIdentity = {
  state: SessionAcpIdentityState;
  acpxRecordId?: string;
  acpxSessionId?: string;
  agentSessionId?: string;
  source: SessionAcpIdentitySource;
  lastUpdatedAt: number;
  reconcile?: SessionAcpIdentityReconcile;
};

/**
 * Why a harness session waits, and until when: every account it may use is
 * resting, so its turn was cut off and the first reset is the earliest it can
 * carry on. One record for the lane that notices the limit and writes it
 * (`AcpSessionManager.recordWait`) and the heartbeat that resumes the session
 * past `until` (`gateway/harness-heartbeat.ts`). It is read through
 * `harnessWaitOf` (`acp/harness-wait.ts`), never field by field.
 */
export type SessionAcpWaiting = {
  /** When the first account is usable again, in ms since the epoch. */
  until: number;
  /** When the wait began. */
  since: number;
  reason: "all-accounts-resting";
};

/**
 * Why an embedded/teammate/subagent session waits, and until when: every account
 * its turn may use is cooling down with a known reset, so it pauses as `waiting`
 * (never `failed`) and resumes automatically at `until` (`gateway/session-cooldown-wake.ts`).
 */
export type SessionAccountWaiting = {
  /** When the first account is usable again, in ms since the epoch. */
  until: number;
  /** When the wait began. */
  since: number;
  reason: "all-accounts-resting";
  /** Display name of the cooled account as shown on the Accounts page (never a raw profile id). */
  account?: string;
};

/** A harness session's context fill (`SessionEntry.harnessContextFill`). */
export type HarnessContextFill = {
  /** Tokens in its context, as its last `usage_update` said; absent when it never said. */
  used?: number;
  /** Its context window, from the same update. */
  size?: number;
  /** When the harness last reported `used` or `size` (ms since the epoch); before it has, when the fill was begun. */
  at: number;
  /** When it last called Arc's `context_search` (its definition's `acp.memorySearchCall`). */
  memorySearchAt?: number;
  /** Arc's turns that ended on it: above zero, the session has history. */
  turns: number;
  /** Cumulative assistant steps (tool calls and reply segments) recorded for periodic drift checks. */
  steps?: number;
  /** Highest 200-step drift bucket already nudged (`acp/harness-nudge/drift.ts`). */
  driftNudgeBucket?: number;
};

/** One-shot marks recording when a worker's lead was nudged about task count or size (`gateway/worker-overload-check.ts`). */
export type WorkerOverloadNudged = {
  /** Epoch ms when the lead was nudged that this worker reached the task-count threshold. */
  tasksAt?: number;
  /** Epoch ms when the lead was nudged that this worker reached the very-large context/compaction threshold. */
  sizeAt?: number;
};

export type SessionAcpMeta = {
  backend: string;
  agent: string;
  runtimeSessionName: string;
  identity?: SessionAcpIdentity;
  mode: "persistent" | "oneshot";
  runtimeOptions?: AcpSessionRuntimeOptions;
  cwd?: string;
  state: "idle" | "running" | "error";
  lastActivityAt: number;
  lastError?: string;
  /**
   * Set while the session waits for an account to reset (`SessionAcpWaiting`),
   * beside the `idle` or `error` state its cut turn left. A turn starting
   * drops it, and so does a cancel; every other write carries it
   * (`carryHarnessWait`, `acp/harness-wait.ts`).
   */
  waiting?: SessionAcpWaiting;
  /**
   * The model the agent reports as current for this session, as the ACP
   * runtime's status last stated it (acpx's current model id). It is in the
   * agent's OWN namespace, an id or tier name its adapter or CLI uses, and is
   * not a catalogue `<provider>/<id>` ref: nothing that prices or picks models
   * reads it. Recorded when a turn's model is applied and refreshed after each
   * persistent turn, so what a spawn's note said can be checked afterwards
   * (old tracker #852). Absent when the agent names none.
   */
  currentModel?: string;
  /**
   * The install's host rules (private-repo/1p/plans/install-extensions/) have not reached
   * this harness session yet, so the next turn leads with them. Set when Player
   * One starts a fresh harness session while there are host rules to send (a
   * resume that fell back to another harness session included), and cleared
   * once a turn carrying them reached the harness. A oneshot session keeps it
   * set, because each of its turns starts a fresh harness session. Absent
   * otherwise, and always absent when no host rule can be read.
   */
  operatorPromptPending?: true;
  /**
   * The turn this session last started was a person's own message in its chat (A-1127-11,
   * `harness-permissions/agent-use.ts`): written as the turn starts (`AcpRunTurnInput.ownChatTurn`), so that turn's
   * resume after a restart keeps that verdict. Absent for any other turn.
   */
  ownChatTurn?: true;
  /**
   * A hash of the hand-over this harness agent's session was last given (`acp/control-plane/manager.hand-over.ts`):
   * in its system prompt at its first start, or at the head of a turn. A harness keeps its first start's prompt
   * through every resume, so a resume compares the hand-over its files make now with this. Absent for a session whose
   * agent is no harness agent.
   */
  handOverHash?: string;
  /** The next turn leads with the hand-over: it has not reached the harness yet, or it changed since it did. */
  handOverPending?: true;
  /**
   * The stored model (`runtimeOptions.model`) was explicitly pinned for this session (via start `model`, `/model`, or
   * `sessions.patch`), rather than seeded from the agent's default (`harness.model`). Own-sign-in harnesses verify
   * explicitly pinned models against the signed-in account's live list and refuse if unservable instead of falling back.
   */
  modelPinned?: true;
  /**
   * The stored effort (`runtimeOptions.backendExtras.thought_level`) was seeded from the agent's default
   * (`harness.effort`), not picked explicitly for this session, so a `[level]` on the landed routing-profile chain
   * entry beats it while an explicit user pick beats both (`manager.runtime-controls.ts`). Absent for an explicit pick.
   */
  effortFromAgentDefault?: true;
  /**
   * Whether a person named the account in the stored model (`provider/model@account`), decided once and kept for as long
   * as the session holds that model, though its agent's default changes (`acp/model-account-record.ts`). Absent for a
   * model that names no account, and until the session's next turn for a model just set.
   */
  modelAccount?: { model: string; byPerson: boolean };
};

export type AcpSessionRuntimeOptions = {
  /**
   * ACP runtime mode set via session/set_mode (for example: "plan", "normal", "auto").
   */
  runtimeMode?: string;
  /** ACP runtime config option: model id. */
  model?: string;
  /** Working directory override for ACP session turns. */
  cwd?: string;
  /** ACP runtime config option: permission profile id. */
  permissionProfile?: string;
  /** ACP runtime config option: per-turn timeout in seconds. */
  timeoutSeconds?: number;
  /** Backend-specific option bag mapped through session/set_config_option. */
  backendExtras?: Record<string, string>;
};

/**
 * Somebody on the other side of a conversation this chat holds with another
 * instance, as this instance last attributed them.
 *
 * One per speaker per conversation, keyed by the conversation's context key
 * and the speaker: a conversation can carry more than one voice from the other
 * side. Written by the A2A ingress only when a speaker is new or changed, and
 * bounded per conversation (`a2a/conversation/participants.ts`). Read for the
 * model's tag, the chat page's names and faces, and the addressee of a send. A
 * display fact: it confers no authority.
 */
export type SessionParticipant = {
  /**
   * The conversation's context key (`<grantId>:<peerContextId>`). NOT unique:
   * each speaker of a conversation has an entry of their own
   * (`a2a/conversation/participants.ts`), and they share it.
   */
  id: string;
  /**
   * Which speaker of that conversation this is: the key the contact lookup
   * files them under, else their kind and name. Absent on an entry written
   * when a conversation kept one speaker; read it through
   * `participantSpeakerKey`.
   */
  speaker?: string;
  kind: "agent" | "human" | "visitor";
  displayName: string;
  /** This instance's id for the connection they spoke over. */
  peerId: string;
  /** A same-origin path to a picture this instance keeps, never a peer's URL. */
  avatarRef?: string;
  /**
   * Their contact in this instance's directory, found or created when they
   * first spoke (`a2a/conversation/speaker-contact.ts`). Resolve the name from
   * it when drawing, so a rename there reaches every chat. Absent on a row
   * written before contacts existed, or while the directory could not answer.
   */
  contactId?: string;
  /**
   * The contact's channel they spoke on, so the model's tag can say whether
   * that channel is verified. Absent wherever `contactId` is, and on rows
   * written before it was kept.
   */
  channelId?: string;
  /**
   * That contact's agent-or-person column. For a connected instance it agrees
   * with `kind`; for a public-link caller (`kind: "visitor"`) it is what the
   * caller declared, a person when it declared nothing.
   */
  isAgent?: boolean;
};

/**
 * Who chose a chat's pinned model when it was not the operator: an agent through its `models` tool, Auto, or the
 * routing entry (a rule's or the agent's routing profile's) its harness start took.
 */
export type ModelInitiatedBy = "agent" | "auto" | "rule";

/** The routing rule a harness start took its model from, as it stood then. */
export type ModelRule = { ruleId: string; when: RoutingPredicate[] };

/** Who assigned a session's account pool (`operator`, `agent`, or `inherited` from a delegating parent). */
export type SessionPoolAssignedBy = "operator" | "agent" | "inherited";

/** Lifecycle events on which the runtime reminds or holds the session to review and confirm a pin. */
export type PinTrigger = "pre-compaction" | "post-compaction";

/** Durable after-compaction check hold armed on a session with `post-compaction` pins. */
export type PostCompactionHold = {
  /** Compaction episode id that armed this hold (used for idempotency). */
  operationId: string;
  /** Epoch ms when the hold was armed. */
  armedAt: number;
  /** Active `post-compaction` pin ids captured when compaction completed. */
  pinIds: string[];
  /** Number of hidden post-compaction check turns already run for this hold. */
  checkTurns: number;
};

/**
 * One pin on a session (`sessions/session-pins.ts`). A file or a text is the
 * pin itself. A skill or a tool is loaded in `loadedSkills` or `loadedTools`,
 * and its entry here only says who pinned it and when.
 */
export type SessionPin = {
  id: string;
  kind: "file" | "text" | "skill" | "tool";
  /** A workspace path, the text, a skill name or a tool name. */
  value: string;
  /** Optional lifecycle triggers (files, texts and skills only; never tools). */
  triggers?: PinTrigger[];
  /** The session that pinned it, by key and its label then, or the operator (the gateway's `pins.*`). */
  by: { sessionKey: string; label?: string } | { operator: true };
  /** When, epoch milliseconds. */
  at: number;
};

/** A session's first request as the provider counted it, and the model that counted it. */
export type MeasuredBasePrompt = {
  tokens: number;
  provider: string;
  model: string;
};

export type SessionPair = {
  /** Canonical session key of the paired partner (for example, an author paired with a reviewer). */
  sessionKey: string;
  /** Canonical session key of the lead that created the pairing. */
  pairedBy: string;
};

/** Schema version of a runtime-authored per-session execution target (`SessionEntry.sessionTarget`). */
export const SESSION_TARGET_VERSION = 1 as const;

/** Native Arc harness identifier used beside external `HarnessId` values in `SessionTarget`. */
export const NATIVE_SESSION_HARNESS = "arc" as const;

/** Execution harness for a session target: native Arc or one of the external coding harnesses (`canon/harnesses`). */
export type SessionTargetHarness = typeof NATIVE_SESSION_HARNESS | HarnessId;

/**
 * Reference to a fixed sign-in store location held on a paired computer for machine-signed-in harnesses.
 *
 * Identifies the store location only (`provider`, optional `home` matching `AcpRuntimeComputer.home`, and
 * canonical `profileId` from `machineSignInProfileId(place.nodeId, provider, home)`). Never holds credentials,
 * secrets, or routed `:via:` accounts, and is not proof of the signed-in account identity (which later
 * integration revalidates at use).
 */
export type SessionTargetSignInRef = {
  provider: MachineSignInProvider;
  /** Canonical machine sign-in store profile id (`machineSignInProfileId`), matching `place.nodeId` and `home`. */
  profileId: string;
  /** Optional sign-in home folder name (`isMachineSignInHome`); absent means the computer account's own home. */
  home?: string;
  /**
   * The account's identity anchor when the session started (its email): a resume on another account is refused, so a
   * chat never moves to a replacement sign-in. Absent on targets recorded before it, and on accounts with none yet.
   */
  expectedEmail?: string;
};

export type SessionTargetBase = {
  version: typeof SESSION_TARGET_VERSION;
  /** Canonical normalized session key this target is bound to. */
  sessionKey: string;
  /** Canonical normalized agent id owning this session (must match `sessionKey`; confers no authority). */
  agentId: string;
  /** Epoch ms when the runtime committed this target. */
  recordedAt: number;
};

export type NativeSessionTarget = SessionTargetBase & {
  kind: "native";
  harness: typeof NATIVE_SESSION_HARNESS;
};

export type HarnessSessionTarget = SessionTargetBase & {
  kind: "harness";
  harness: HarnessId;
  /** Where the external harness runs: this installation (`gateway`) or a paired Sidekick computer (`sidekick`). */
  place: PlaceRef;
  /** Fixed machine sign-in store reference; required for machine-signed-in harnesses, forbidden for endpoint-routed harnesses. */
  signIn?: SessionTargetSignInRef;
};

/**
 * Runtime-authored, owner-bound execution target recorded once on a session (`sessions/session-target.ts`).
 *
 * Absent on legacy sessions (all pre-existing semantics stay unchanged when absent). Agent, node, project/pool
 * policy, model, effort, route, account pin, reach, and conversation handles remain in their existing owners
 * and are never duplicated here as authority.
 */
export type SessionTarget = NativeSessionTarget | HarnessSessionTarget;

/** What chose the harness a chat runs on, as its start decided it (`sessions/harness-chosen-by.ts`). */
export type HarnessChosenBy =
  /** The operator picked it for this chat. */
  | { by: "you" }
  /** An agent named it for a chat it started. */
  | { by: "agent" }
  /** A routing rule's entry named it. */
  | { by: "rule"; ruleId: string }
  /** The agent's own setup: nothing else named one. */
  | { by: "agent-default" }
  /** The start asked for Auto. */
  | { by: "auto" };

export type SessionEntry = {
  /**
   * Last delivered heartbeat payload (used to suppress duplicate heartbeat notifications).
   * Stored on the main session entry.
   */
  lastHeartbeatText?: string;
  /** Timestamp (ms) when lastHeartbeatText was delivered. */
  lastHeartbeatSentAt?: number;
  sessionId: string;
  /** Player One-owned session metadata version. Absent means legacy/unsupported. */
  playerOneSessionVersion?: number;
  updatedAt: number;
  sessionFile?: string;
  /**
   * True once a turn here came from the operator's own connection, or the
   * operator's turn started this session. Platform-initiated re-entries into it
   * -- job completion callbacks, needs-input prompts, announce turns -- arrive
   * on a synthetic WRITE-scope client, so without this the owner-only tool set
   * (`oc_cron`, `webhook`, `runtime`, ...) would silently disappear for exactly
   * the turns that need to schedule follow-up work. Only ever consulted for
   * runs that are not external-user provenance, so a non-owner reaching the
   * session cannot inherit owner powers, and only in the operator's own chats:
   * `storedOwnerMarkCounts` (agents/tools/policy/inside-session.ts) says where.
   */
  ownerAuthority?: boolean;
  /**
   * Parent session key that spawned this session (used for sandbox session-tool
   * scoping). History: immutable once set, so a move never changes it; who the
   * session reports to now is `reportsTo`, read through `leadKeyOf`.
   */
  spawnedBy?: string;
  /**
   * The session this one reports to now: its manager in an arc, the lead of its
   * team everywhere. A session's place can change while `spawnedBy` keeps who
   * started it. Never read directly: `leadKeyOf` (sessions/session-lineage.ts)
   * is the one reader of who is above, and falls back to `spawnedBy` and then
   * `parentSessionKey` for a row that does not carry it.
   */
  reportsTo?: string;
  /**
   * Who started this chat when not the operator:
   * - `mcp:<key id>` for a coding harness that started it through `chat_start` (`sessions.create`),
   *   read by `inbox.read` (display and routing fact; confers no authority).
   * - `software:<actor>` for a software platform caller (written once beside `messageOrigin: "api"`
   *   at session creation in `gateway/platform-caller.ts` / `agent.ts` / `chat.ts`), scoping each
   *   software actor to the sessions it started (D-1126, T-b491e53fd0ad).
   */
  startedBy?: string;
  /** Workspace inherited by spawned sessions and reused on later turns for the same child session. */
  spawnedWorkspaceDir?: string;
  /**
   * Where the turn that started this helper chat came from
   * (`sessions/message-origin.ts`); immutable once set. Every later turn of the
   * chat is judged by it when it is outside (`sessions/session-origin.ts`).
   * Not `origin`, which is where the chat delivers its replies.
   */
  messageOrigin?: MessageOrigin;
  /**
   * Producer-stamped webhook endpoint ID (`whk_...`) or `hooks.mappings` ID on
   * a `hook:*` ingress session row (T-1210). Overwritten (or cleared) by the
   * hook ingress producer on each hook run; never read from request input.
   */
  hookSourceId?: string;
  /**
   * The scheduled jobs the turn that started this helper chat descends from,
   * by id (`sessions/turn-scheduled-jobs.ts`); written beside `messageOrigin`
   * and immutable once set. Every later turn of the chat carries them
   * (`sessions/session-origin.ts`).
   */
  scheduledJobs?: string[];
  /** And by id, the maker the runtime stamped on each as it fired; written with them. */
  scheduledJobMakers?: ScheduledJobMakers;
  /**
   * Written by an older build on a helper chat started by a turn that could
   * not reach the operator's paired devices, with that turn's reason. No
   * longer written; read as an outside origin (`sessions/session-origin.ts`).
   */
  operatorDeviceDenial?: string;
  /** Explicit parent session linkage for dashboard-created child sessions. */
  parentSessionKey?: string;
  /**
   * Optional one-job peer pairing set by `teammate(action="start", pairWith=...)`
   * (`sessions/paired-session.ts`). Stored only on the started worker's row; its
   * lead stays `leadKeyOf`. Written via partial update before the first turn, so
   * the live row owns it (`merge-load-state.ts`).
   */
  pairedWith?: SessionPair;
  /**
   * Forward index of the child sessions this session spawned (sub-agents),
   * kept on the spawner's own record so a session's children can be read in one
   * place without scanning its transcript. Appended atomically at spawn time
   * via the `appendChildSessionKey` patch; the in-memory subagent registry is
   * the backstop, and `session_group.get` reconciles both into the tree.
   */
  childSessionKeys?: string[];
  /** True after a thread/topic session has been forked from its parent transcript once. */
  forkedFromParent?: boolean;
  /** Subagent spawn depth (0 = main, 1 = sub-agent, 2 = sub-sub-agent). */
  spawnDepth?: number;
  /**
   * Root of this chat's team: the key of the topmost lead chat in the spawn
   * chain, or this session's own key when it is itself a root lead.
   *
   * Written at creation by every spawner path alongside `spawnedBy` and
   * `spawnDepth`, so a whole team is one indexed `WHERE root = ?` instead of a
   * walk up and back down the parent chain. Never null on a row written after
   * schema v7; older rows are filled by the bounded lineage backfill.
   *
   * It is a cache of a fact the chain already holds, so it is authoritative for
   * reads and rebuildable from the lead chain (`leadKeyOf`) if it is ever
   * wrong. The lead itself is NOT duplicated here.
   */
  rootSessionKey?: string;
  /** Explicit role assigned at spawn time for subagent tool policy/control decisions. */
  subagentRole?: "orchestrator" | "leaf";
  /** Explicit control scope assigned at spawn time for subagent control decisions. */
  subagentControlScope?: "children" | "none";
  /** Capability routing scope assigned at spawn time and reused on later turns. */
  subagentRoutingScope?: string;
  systemSent?: boolean;
  abortedLastRun?: boolean;
  /** Stable first-run start time for subagent sessions, persisted after completion. */
  startedAt?: number;
  /** Latest completed run end time for subagent sessions, persisted after completion. */
  endedAt?: number;
  /** Accumulated runtime across subagent follow-up runs, persisted after completion. */
  runtimeMs?: number;
  /** Final persisted subagent run status, used after in-memory run archival. */
  status?: "running" | "done" | "waiting" | "failed" | "killed" | "timeout";
  /** Set while an embedded/teammate/subagent session waits for an account cooldown reset (T-1210). */
  waiting?: SessionAccountWaiting;
  /**
   * One of a coding harness's own subagents, kept as a helper session of the harness chat that ran it
   * (`gateway/harness-subagent-session.ts`): its harness and that chat. Read-only: only its parent runs it.
   */
  harnessSubagent?: { harness: string; parentSessionKey: string };
  /**
   * Session-level stop cutoff captured when /stop is received.
   * Messages at/before this boundary are skipped to avoid replaying
   * queued pre-stop backlog.
   */
  abortCutoffMessageSid?: string;
  /** Epoch ms cutoff paired with abortCutoffMessageSid when available. */
  abortCutoffTimestamp?: number;
  chatType?: SessionChatType;
  thinkingLevel?: string;
  /** Read it with `config/sessions/chat-fast-mode.ts`: an "on" counts only with `fastModeCostShown`. */
  fastMode?: boolean;
  /** Fast mode was turned on where its cost was shown. */
  fastModeCostShown?: true;
  /**
   * The accounts whose cost it was turned on at, and when that was settled (epoch ms): it doesn't follow the chat from a
   * plan onto one that bills per use. Written through `config/sessions/fast-mode-account.ts`.
   */
  fastModeFor?: { accounts: string[]; at: number };
  verboseLevel?: string;
  reasoningLevel?: string;
  elevatedLevel?: string;
  ttsAuto?: TtsAutoMode;
  execHost?: string;
  execSecurity?: string;
  execAsk?: string;
  execNode?: string;
  responseUsage?: "on" | "off" | "tokens" | "full";
  providerOverride?: string;
  modelOverride?: string;
  /**
   * Who selected the current model override, when it was not the operator.
   * Set by `sessions.patch` when the agent switches itself through its own
   * `models` tool, and cleared by any other writer, so the run that first
   * executes on the new model can stamp the actor onto its model snapshot and
   * the divider can say who moved the session (old tracker #331).
   * Absent means the operator did it, which is the ordinary case. `auto` is
   * Auto's choice for a chat started on Auto (agents/auto-model). `rule` is
   * the model of the routing entry a harness start took.
   */
  modelInitiatedBy?: ModelInitiatedBy;
  /** Beside `modelInitiatedBy: "rule"`: the rule; absent when the entry was the agent's routing profile's. */
  modelRule?: ModelRule;
  /**
   * The chat was started on Auto and has not chosen yet: its next turn asks
   * the decision model for its model and effort before it runs, pins the
   * answer, and clears this either way (agents/auto-model, commands/agent.ts).
   */
  autoModelPending?: true;
  /**
   * An agent started the chat on Auto (sessions.patch `autoModel`, which the
   * spawns, the workers and the teammates use), not the operator from the
   * picker: a rule the operator wrote that matches the chat serves it before
   * Auto (agents/auto-model/precedence.ts). Cleared with `autoModelPending`.
   */
  autoModelStartedByAgent?: true;
  /**
   * Auto has been asked for this chat, because it started on Auto or its
   * route is an Auto pick, so an Auto pick does not ask again whatever the
   * answer was (agents/auto-model, commands/agent.ts).
   */
  autoModelAsked?: true;
  /**
   * What Auto decided for this chat, once, for the "why this model" read
   * (whoami): an operator's route matched it and serves it (`route`, nothing
   * pinned), the decision model matched the work to a route (`classified`),
   * or Auto chose by itself (`auto`). `model` is `provider/model`; `route` is
   * the route's name for a person (agents/auto-model/precedence.ts); `rule` is
   * the id of the routing rule whose models Auto chose from. Cleared with any
   * pin that is not Auto's.
   */
  autoModelChoice?: { via: "route" | "classified" | "auto"; model: string; route?: string; rule?: string };
  /**
   * The pin was moved from a key's row to a plan serving the same model
   * (sessions/subscription-preferred-pin.ts): `from` is the row the pick
   * named, `provider/model`. The chat's chip says "On your plan". Cleared by
   * any other writer of the pin (sessions/model-overrides.ts).
   */
  modelOnPlan?: { from: string };
  /**
   * The pin is a fallback the run promoted after the chat's model failed
   * durably (auto-reply/reply/agent-runner.ts, agents/command/session-store.ts):
   * `provider/model` of the model that failed. The chat's chip says "After a
   * fallback", not the operator's pick. Cleared by any other writer of the pin
   * (sessions/model-overrides.ts).
   */
  modelPromotedFrom?: string;
  /**
   * The account written in `modelOverride` (`model@account`) came with a move Arc made to the default, whose entry
   * names it (sessions/reconcile-model-pin.ts): no person picked it. Cleared by any other writer of the pin
   * (sessions/model-overrides.ts).
   */
  modelAccountByArc?: true;
  authProfileOverride?: string;
  authProfileOverrideSource?: "auto" | "user";
  authProfileOverrideCompactionCount?: number;
  /**
   * Beside source `user` only: the account was inherited by a spawned helper from the `model@account` its spawn
   * named, not picked in this chat. A label; routing reads the source alone (`config/sessions/account-pin-source.ts`).
   */
  authProfileOverrideSpawned?: true;
  /**
   * The session's last move between accounts of one provider (account placement, part 6): the placer's choice when
   * its account hit a limit (`limit`), when its cache had gone cold on an account past its stop point (`cache_cold`),
   * when an auto-placed session moved off a plan past its own early stop while warm (`plan_stop`), when a compaction
   * could only run on another account (`compaction`), when its account could not serve for any other reason, a short
   * overload included (`unavailable`), or when it went back from an account that bills per use to its plan
   * (`back_to_plan`). `started_in_place` is no move: the session started on an account that bills per use while the
   * plans in `from` and `leftBefore` could not serve. `authProfileOverride` holds the account it moved to; this says why, and from where.
   */
  authProfileMove?: SessionAccountMove;
  /**
   * The account the chat's turns last started on, per provider that allows no move between its accounts, with the
   * transcript it was recorded for (`agents/auth-profiles/kept-account.ts`, its one reader).
   */
  keptAccounts?: { sessionId: string; byProvider: Record<string, string> };
  /**
   * A harness session's account on the model endpoint, per provider (lowercased): the account its key was last served
   * on, written by the harness pool (`gateway/harness-pool/session-pin.ts`). On the row, keyed by the session, so it
   * outlives a gateway restart and a renewal of the session's key; the pool's in-memory map is only a cache of it.
   * `sessions/session-account.ts` is its one reader.
   */
  harnessAccounts?: Record<string, SessionHarnessAccount>;
  /**
   * The model a routing rule named for the harness this chat's agent already runs on, kept from the start until the
   * chat's first reply, which says in one line that another model answers (`agents/harness-chat-model/ignored-rule-model.ts`).
   */
  ignoredRuleModel?: IgnoredRuleModel;
  /**
   * Account pool bound to this session/task (`routing.db` `account_pools.id`).
   * Absent inherits from parent task/agent/project/Default Pool.
   */
  poolId?: string;
  /** Who assigned `poolId` (`operator`, `agent`, or `inherited` from parent task/session). */
  poolAssignedBy?: SessionPoolAssignedBy;
  /**
   * Internal runtime-only provenance set when a child inherits a session pool whose parent
   * was operator-approved with `poolCoversChildren !== false` (transitively for grandchildren).
   * Never accepted from callers; cleared whenever the session's pool changes or is cleared.
   */
  poolInheritedFromOperator?: true;
  /**
   * When this chat was put back from a backup or archive (`sessions/session-restore.ts`).
   * Its catalogue keeps the original `createdAt`, so this tells a restored chat from
   * one that was really made before an upgrade (`gateway/inherited-operator-pool-proof.ts`).
   */
  importedAt?: number;
  /**
   * When `sessions.patch` wrote this row's inherited pool. Its presence says the
   * row was made after the operator-cover mark existed, so it is never dated as
   * older (`gateway/inherited-operator-pool-proof.ts`). Cleared with the pool.
   */
  poolInheritedAt?: number;
  /**
   * Whether an explicit session `poolId` propagates to spawned child sessions/teammates.
   * `false` means "this chat/task only" (set from a `pool-assign` card with `coversChildren: false`).
   * Absent or `true` propagates to children.
   */
  poolCoversChildren?: boolean;
  /**
   * Active after-compaction check hold armed when compaction completes on a
   * session with `post-compaction` pins (`agents/pins/post-compaction-hold.ts`).
   * Cleared once confirmed, after the check-turn escape cap, or on reset.
   */
  postCompactionHold?: PostCompactionHold;
  groupActivation?: "mention" | "always";
  groupActivationNeedsSystemIntro?: boolean;
  sendPolicy?: "allow" | "deny";
  /**
   * Capture the provider copy for this session: every model request's message
   * array, written under the agent's own state directory and read back through
   * `sessions.modelCopy.list` / `.read`. Off unless explicitly true. This is
   * the only switch on the platform that shows what the MODEL received without
   * a restart or a config write -- see `sessions/model-copy-capture.ts`.
   */
  captureModelCopy?: boolean;
  /**
   * This session's own compaction settings: when it compacts, how large the
   * summary is, and whether it compacts while idle. Absent on every session
   * nobody has changed. A field it does not set takes the configuration's
   * default. Written only by `sessions.patch`, read only through
   * `resolveCompactionSettings` (agents/compaction-settings.ts).
   */
  compaction?: CompactionSettings;
  /**
   * How this chat draws its messages between agents, when the operator chose
   * for this chat alone (Chat settings, This chat, Messages): it wins over the
   * operator's one value for every chat (`teamChatDisplay` on their contact
   * card). Absent when the chat follows that one. Written only by
   * `sessions.patch`; a display fact the UI reads off `session_index.get`, it
   * changes nothing the agent sees.
   */
  teamChatDisplay?: TeamChatDisplayMode;
  /**
   * What the session's last measured turn was, so a compaction with no turn
   * running can repeat its request after a restart, and idle can be timed from
   * it. Written at the end of a run whose last reply the provider measured;
   * one for an earlier transcript is refused when read
   * (agents/pi-embedded-runner/run/session-last-turn-store.ts).
   */
  lastTurn?: StoredSessionLastTurn;
  /**
   * Recorded when an idle compaction check fails for `lastRequestStartedAt`
   * (`gateway/idle-compaction.ts`), so restarts and re-arms do not retry the
   * same request until a new turn updates `lastTurn`. Cleared on the next turn.
   */
  idleCompactionFailure?: StoredIdleCompactionFailure;
  /**
   * When the operator last wrote in this chat themselves (epoch ms), stored with the last turn whenever that turn is
   * the operator's own (`isOperatorsOwnLastTurn`). It keeps a person's chat theirs for idle's default when an agent's
   * message or a scheduled run is the last turn (agents/compaction-settings.ts, A-1127-03).
   */
  operatorTurnAt?: number;
  /**
   * The latest turn's origin and scheduled jobs, written as each turn starts, whether or not it ends with a measured
   * reply (run/session-last-turn-store.ts, `persistSessionTurnStart`). A system entry after a gateway restart
   * continues it (`sessions/session-origin.ts`, `lastTurnStartOfSessionRow`).
   */
  lastTurnStart?: StoredSessionTurnStart;
  /**
   * The provider's count of this session's first request, its system prompt,
   * tools and first message, with the model that measured it: the base a
   * compaction percentage counts the room above (agents/compaction-base-prompt.ts).
   * Recorded once, by the turn that first measures it, so a compaction that
   * later removes that request from the transcript does not lose it.
   */
  measuredBasePrompt?: MeasuredBasePrompt;
  queueMode?: "steer" | "followup" | "collect" | "steer-backlog" | "steer+backlog" | "queue" | "interrupt";
  queueDebounceMs?: number;
  queueCap?: number;
  queueDrop?: "old" | "new" | "summarize";
  inputTokens?: number;
  outputTokens?: number;
  /**
   * Output tokens from the final provider call whose prompt is stored in
   * `totalTokens`. Unlike `outputTokens`, this is not accumulated across a
   * tool loop. Fallback admission adds it to the previous prompt snapshot to
   * project the persisted transcript at the start of the next turn.
   */
  lastCallOutputTokens?: number;
  totalTokens?: number;
  /**
   * Whether totalTokens reflects a fresh context snapshot for the latest run.
   * Undefined means legacy/unknown freshness; false forces consumers to treat
   * totalTokens as stale/unknown for context-utilization displays.
   */
  totalTokensFresh?: boolean;
  estimatedCostUsd?: number;
  cacheRead?: number;
  cacheWrite?: number;
  /**
   * The provider/model pair that PRODUCED the usage snapshot above.
   *
   * Distinct from `modelProvider`/`model`, which are the session's CURRENT
   * runtime selection. The two diverge the moment a `/model` switch lands with
   * no intervening turn, leaving the old measurement beside a new model.
   *
   * Token counts do not transfer across tokenizer families (Anthropic changed
   * tokenizer at Opus 4.7), so a measurement without its own provenance cannot
   * be validated against a target model and must be treated as unknown. See
   * resolveThreadSize in ../../sessions/thread-size.ts.
   */
  usageModelProvider?: string;
  usageModel?: string;
  /**
   * The account that produced the usage snapshot above was on a plan
   * (agents/account-plan-cost.ts), so that run cost nothing per token. An
   * estimate from the snapshot's counts (the status card's cost) passes it
   * on and prices zero, as the run's messages were. Travels with the snapshot:
   * cleared and copied where `usageModel` is. Not in the portable backup keys,
   * which leave account state behind.
   */
  usageAccountPlan?: true;
  modelProvider?: string;
  model?: string;
  /**
   * Last selected/runtime model pair for which a fallback notice was emitted.
   * Used to avoid repeating the same fallback notice every turn.
   */
  fallbackNoticeSelectedModel?: string;
  fallbackNoticeActiveModel?: string;
  fallbackNoticeReason?: string;
  /** Per-turn temporary fallback while a pinned model's accounts are cooling (pin stays intact; D-1203). */
  temporaryFallback?: {
    active: boolean;
    pinnedModel: string;
    fallbackModel: string;
    reason: string;
    retryAt?: number;
    /** Set when the pool's account list passed over the pin for the turn (`sessions/pin-drop-notice.ts`), not a cooldown. */
    poolFence?: true;
  };
  /** One-shot notice emitted when a genuinely disabled/removed session pin was lazily repinned to the active default (D-1203). */
  repinNotice?: {
    oldModel: string;
    newModel: string;
    reason: string;
    at: number;
    /** Only the picked account was cleared: the model is the same on both sides, and `reason` says it all. */
    accountOnly?: true;
    /** The chat keeps the choice it had, on another account: its pin still reads as chosen by whoever chose it. */
    keepsChoice?: true;
  };
  /**
   * `repinNotice.at` of the last notice a channel or API reply carried (`sessions/repin-notice-delivery.ts`).
   * `repinNotice` itself stays, so the web UI still reads it; a notice is pending while its `at` is newer than this.
   */
  repinNoticeSentAt?: number;
  /**
   * The last pool-fence fallback (`temporaryFallback` with `poolFence`) a channel or API reply carried, as
   * pinned model, route model and reason (`sessions/repin-notice-delivery.ts`). Another reply carries it
   * again only once one of the three changes.
   */
  poolFenceNoticeSentKey?: string;
  contextTokens?: number;
  compactionCount?: number;
  /** Next turn-boundary time at which a conversation-memory reminder is due. */
  memoryReminderNextAt?: number;
  /** Completed agent replies since the previous conversation-memory reminder. */
  memoryReminderReplyCount?: number;
  /**
   * A coding harness session's context fill and last memory search, as its harness reported them
   * (`acp/harness-client/context-fill.ts`), written once per turn that ends. Read by the memory nudges
   * (`acp/harness-nudges.ts`). Absent for any other session, and for a harness session that has had no turn since.
   */
  harnessContextFill?: HarnessContextFill;
  /**
   * Once-per-threshold marks for proactive worker-overload nudges to the worker's lead
   * (`gateway/worker-overload-check.ts`), so each threshold fires at most once per worker session.
   */
  workerOverloadNudged?: WorkerOverloadNudged;
  /**
   * Until when (ms) a connected instance may tell this chat that a late reply
   * is ready. Passive: nothing fires at expiry, it is only compared with now
   * when a poke arrives. `a2a/conversation/reply-window.ts` is the one owner.
   */
  a2aRepliesAllowedUntil?: number;
  /**
   * Who this chat's conversations with other instances are with, one per
   * conversation. Kept on the entry's JSON document, so it needed no migration;
   * never projected into `sessions.list` or the catalogue.
   */
  participants?: SessionParticipant[];
  cliSessionIds?: Record<string, string>;
  claudeCliSessionId?: string;
  /**
   * The program sessions this runtime started itself for this chat, by provider (`agents/cli-session.ts`): a session
   * only ever resumed here is not among them. Kept on the entry's JSON document, so it needed no migration.
   */
  cliSessionMarks?: Record<string, string>;
  /** Saved chat title, overlaid from the dedicated sessions.db authority column. */
  title?: string | null;
  /** Positive provenance for the saved title. Null means legacy or otherwise unknown. */
  titleSource?: SessionTitleSource | null;
  /** Independent title-write timestamp. Title changes never alter `updatedAt`. */
  titleUpdatedAt?: string | null;
  label?: string;
  /**
   * The label this chat had when it was moved to the Trash, which gave the
   * label up for another chat to take (`trash/chat-trash-label.ts`); restored
   * with the chat when no other chat has taken it since.
   */
  trashedLabel?: string;
  displayName?: string;
  /**
   * One sentence saying what this chat is for, written by the agent that
   * spawned it (operator ruling 2026-09-15). Not a title and not a label: the
   * title names the chat, the label is a machine handle, and this is the line
   * the team surfaces show under the name. Absent on chats nobody described.
   */
  description?: string;
  /**
   * One line the session writes about itself: what it is doing now (arc).
   * Only the session itself sets it (`subagents action=status`), and the tree
   * shows it beside `description`, which its creator wrote. Absent until set.
   */
  statusLine?: string;
  /**
   * A manager's stop halted this session (arc): when, and the key of the
   * session that stopped its branch ("operator" for the operator's own kill).
   * Written for every session in the halted branch, idle or running, beside
   * `status`, which still says how its last run ended: a worker that finished
   * cleanly stays `done`. Cleared when a message from its own manager starts
   * its next turn, the resume (`gateway/session-lifecycle-state.ts`).
   */
  haltedAt?: number;
  /**
   * The row was made before the chat started, to keep its refused first message or the origin of one still starting:
   * where the chat runs is not settled yet (`sessions/chat-started.ts`). Dropped when a message starts the chat.
   */
  startRefused?: true;
  haltedBy?: string;
  /**
   * When this session last sent its own lead a message (`teammate` start or
   * send), so the end of its run can tell whether it reported in that run:
   * a manager is woken only for a session below it that did not
   * (`agents/session-end-notice.ts`). Written mid-run, so the live row owns it
   * (`merge-load-state.ts`).
   */
  lastReportedAt?: number;
  /**
   * The wakes that halt removed, each as it can be set again
   * (`agents/session-wakes.ts`), so a session that takes this one's position
   * over has them again: the take-over takes them off this row in the claim's
   * own write. Cleared with the halt when the halt is lifted, since a resumed
   * session sets its own wakes again.
   */
  haltedWakes?: HaltedWake[];
  /**
   * The messages a person or a teammate had written to this session that it
   * had not read when the halt dropped them (`agents/halted-inputs.ts`), so a
   * session that takes this one's position over still gets them: the take-over
   * takes them off this row in the claim's own write. The halt's lift clears
   * them: a resumed session is the same session, and what its halt dropped
   * stays dropped for it.
   */
  haltedInputs?: HaltedInput[];
  /**
   * Arc's team: the id of the team this session is a member of, a short slug
   * the manager that leads that team made (`sessions/arc-team.ts`). Written by
   * `teammate` start and kept across a reset; absent outside an arc. Not the
   * lineage "team" above, which is derived from who spawned whom.
   */
  arcTeam?: string;
  /**
   * The session's role, free text such as "manager", "worker" or
   * "specialist" (`sessions/session-role.ts`). Written by `teammate` start and
   * kept across a reset. For Arc "manager" leads and any other role is a
   * worker. Rows written before 2026-11-11 named it `arcRole`; the session
   * store renames it once when it opens (`sessions-db.ts`).
   */
  role?: string;
  /**
   * The divisions this session leads: the ones it was started or moved to
   * found, any number (a start naming a new id founds a division and the new
   * session leads it), and the ones a replacement takes over with its position.
   * A division's id is here on one row only, its first manager's, and that
   * session's own `arcTeam` is the same id. The division's other managers have
   * `arcTeam` and the manager role and no `arcTeamsLed` for it: they report to
   * the manager above the division, its main manager (`sessions/arc-team.ts`).
   * Written mid-run, so the live row owns it (`merge-load-state.ts`).
   */
  arcTeamsLed?: string[];
  /**
   * The Vault items a coding harness session reads as files, named by the
   * session that started it (`teammate` start, `keys`): each with the
   * environment variable that holds its file's path. Never a value. Written
   * once when the harness is started and read at each turn, which re-checks
   * the harness's grant before delivering (`vault/harness-key-files.ts`).
   */
  harnessKeys?: HarnessKeyRef[];
  /**
   * The operator's go-ahead for the arc this session heads, when (Frank,
   * 2026-11-14). Only on an arc's top session, written only by `arc.approve`
   * from an operator connection (`sessions/arc-approval.ts`): the sessions
   * working inside the arc may then count the brief and directives pinned to
   * them as the operator's instruction when they choose a model outside
   * routing. Written mid-run, so the live row owns it, and kept across a reset.
   */
  arcApprovedAt?: number;
  /**
   * The team this session works in: a team's id in the teams store
   * (`teams/`), core and not Arc's (`arcTeam` is an arc's own). Written by
   * `teammate` start when it names the team, places the work within it, or
   * starts from a session in one, which the new session then stays in; kept
   * across a reset (`sessions/session-core-team.ts`). No column: it lives in
   * the row's document, as `arcTeam` does.
   */
  team?: string;
  channel?: string;
  groupId?: string;
  subject?: string;
  groupChannel?: string;
  space?: string;
  origin?: SessionOrigin;
  deliveryContext?: DeliveryContext;
  lastChannel?: SessionChannelId;
  lastTo?: string;
  lastAccountId?: string;
  lastThreadId?: string | number;
  skillsSnapshot?: SessionSkillSnapshot;
  systemPromptReport?: SessionSystemPromptReport;
  acp?: SessionAcpMeta;
  /**
   * Runtime-authored, owner-bound per-session execution target (`sessions/session-target.ts`).
   * Distinguishes native Arc execution from external harness execution (with machine and fixed sign-in
   * reference where relevant). Written once via locked partial update (`sessions/session-target-store.ts`),
   * so the live row owns it (`merge-load-state.ts`). Absent on legacy sessions.
   */
  sessionTarget?: SessionTarget;
  /** What chose that target's harness, written with it. Absent on a chat started before it was recorded, or not known. */
  harnessChosenBy?: HarnessChosenBy;
  /**
   * G1 fork extension (tiered-tools-visibility): names of tools the agent
   * has loaded via `tools_load` this session, in load order. Read by the
   * plugin's before_prompt_build hook to attach the corresponding tool
   * schemas to the per-turn API tools array. Mutated by the `tools_load`
   * and `tools_manage` tool implementations. Replaces the older sidecar
   * `~/.1p/promotions/<hash>.json` store.
   */
  loadedTools?: string[];
  /**
   * G1 fork extension (tiered-tools-visibility): names of skills the agent
   * has promoted via `skills_load({ persistent: true })` this session, in
   * load order. Same role as loadedTools but for the system-prompt skills
   * section (skill content gets re-injected each turn while the name is in
   * this list). Mutated by `skills_load`.
   */
  loadedSkills?: string[];
  /**
   * What is pinned to this session (`sessions/session-pins.ts`, the `pins`
   * tool): each file and text pinned to it, and who pinned each skill in
   * `loadedSkills` and each tool in `loadedTools`, which stay those loaders'
   * one store. A file's or a text's full text reaches the model as a
   * `pinned-files` transcript entry before the first model call and again
   * after each compaction; never in the system prompt. Absent on every session
   * nobody pinned anything to.
   */
  pins?: SessionPin[];
  /**
   * What a hydrated context_search has put in the model's window this side of
   * the last compaction: skill bodies and note spans, each with the digest it
   * had (search/hydrate/record.ts). Kept by the runtime, never reported by the
   * agent; a compaction makes it stale, and a read then starts empty.
   */
  hydrated?: {
    compactionCount: number;
    skills: Record<string, string>;
    notes: Record<string, string>;
  };
  /**
   * Repository memory spaces that actually answered a `context_search` in this
   * session (`search/searched-repos-record.ts`), kept by the runtime so coder
   * reports carry an authoritative `Repos searched:` line. Never includes
   * timed-out, refused, or trimmed sources; cleared on conversation reset.
   */
  searchedRepos?: string[];
  /**
   * G1 fork extension: conversation modes enabled for this session. Modes are
   * runtime state, separate from the skills and tools they make available.
   */
  conversationModes?: string[];
  /** G1 fork: conversation-scoped TODOs, agent-managed and read-only in the UI. */
  todos?: {
    revision: number;
    updatedAt: number;
    items: Array<{
      id: string;
      text: string;
      status: "pending" | "in_progress" | "completed" | "failed";
      reason?: string;
    }>;
  };
  /**
   * The conversation's named TODO lists, beside the unnamed one in `todos`
   * (`sessions/todo-lists.ts`). `hidden` keeps a list from being drawn; it is
   * not an access rule. Written and cleared wherever `todos` is.
   */
  todoLists?: Array<{
    name: string;
    hidden: boolean;
    revision: number;
    updatedAt: number | null;
    items: Array<{
      id: string;
      text: string;
      status: "pending" | "in_progress" | "completed" | "failed";
      detail?: string;
      reason?: string;
    }>;
  }>;
};

export type SessionTitleSource = "user" | "auto" | "derived" | "system";

function normalizeRuntimeField(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function normalizeSessionRuntimeModelFields(entry: SessionEntry): SessionEntry {
  const normalizedModel = normalizeRuntimeField(entry.model);
  const normalizedProvider = normalizeRuntimeField(entry.modelProvider);
  let next = entry;

  if (!normalizedModel) {
    if (entry.model !== undefined || entry.modelProvider !== undefined) {
      next = { ...next };
      delete next.model;
      delete next.modelProvider;
    }
    return next;
  }

  if (entry.model !== normalizedModel) {
    if (next === entry) {
      next = { ...next };
    }
    next.model = normalizedModel;
  }

  if (!normalizedProvider) {
    if (entry.modelProvider !== undefined) {
      if (next === entry) {
        next = { ...next };
      }
      delete next.modelProvider;
    }
    return next;
  }

  if (entry.modelProvider !== normalizedProvider) {
    if (next === entry) {
      next = { ...next };
    }
    next.modelProvider = normalizedProvider;
  }
  return next;
}

export function setSessionRuntimeModel(entry: SessionEntry, runtime: { provider: string; model: string }): boolean {
  const provider = runtime.provider.trim();
  const model = runtime.model.trim();
  if (!provider || !model) {
    return false;
  }
  entry.modelProvider = provider;
  entry.model = model;
  return true;
}

/**
 * What the question "does the model's window hold this skill" reads of a
 * session row: the skills it keeps loaded (rebuilt into the system prompt),
 * the hydration record and the compaction count the record is read against
 * (`search/hydrate/record.ts`).
 */
export type SkillWindowRow = Pick<SessionEntry, "loadedSkills" | "hydrated" | "compactionCount">;

export type SessionEntryMergePolicy = "touch-activity" | "preserve-activity";

type MergeSessionEntryOptions = {
  policy?: SessionEntryMergePolicy;
  now?: number;
};

function resolveMergedUpdatedAt(
  existing: SessionEntry | undefined,
  patch: Partial<SessionEntry>,
  options?: MergeSessionEntryOptions,
): number {
  if (options?.policy === "preserve-activity" && existing) {
    return existing.updatedAt ?? patch.updatedAt ?? options.now ?? Date.now();
  }
  return Math.max(existing?.updatedAt ?? 0, patch.updatedAt ?? 0, options?.now ?? Date.now());
}

export function mergeSessionEntryWithPolicy(
  existing: SessionEntry | undefined,
  patch: Partial<SessionEntry>,
  options?: MergeSessionEntryOptions,
): SessionEntry {
  const sessionId = patch.sessionId ?? existing?.sessionId ?? crypto.randomUUID();
  const updatedAt = resolveMergedUpdatedAt(existing, patch, options);
  if (!existing) {
    return normalizeSessionRuntimeModelFields({
      ...patch,
      sessionId,
      playerOneSessionVersion: patch.playerOneSessionVersion ?? CURRENT_PLAYER_ONE_SESSION_VERSION,
      updatedAt,
    });
  }
  const next = { ...existing, ...patch, sessionId, updatedAt };

  // Guard against stale provider carry-over when callers patch runtime model
  // without also patching runtime provider.
  if (Object.hasOwn(patch, "model") && !Object.hasOwn(patch, "modelProvider")) {
    const patchedModel = normalizeRuntimeField(patch.model);
    const existingModel = normalizeRuntimeField(existing.model);
    if (patchedModel && patchedModel !== existingModel) {
      delete next.modelProvider;
    }
  }
  return normalizeSessionRuntimeModelFields(next);
}

export function mergeSessionEntry(existing: SessionEntry | undefined, patch: Partial<SessionEntry>): SessionEntry {
  return mergeSessionEntryWithPolicy(existing, patch);
}

export function mergeSessionEntryPreserveActivity(
  existing: SessionEntry | undefined,
  patch: Partial<SessionEntry>,
): SessionEntry {
  return mergeSessionEntryWithPolicy(existing, patch, {
    policy: "preserve-activity",
  });
}

export function resolveFreshSessionTotalTokens(
  entry?: Pick<SessionEntry, "totalTokens" | "totalTokensFresh"> | null,
): number | undefined {
  const total = entry?.totalTokens;
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0) {
    return undefined;
  }
  if (entry?.totalTokensFresh === false) {
    return undefined;
  }
  return total;
}

type SessionProjectedUsage = Pick<
  SessionEntry,
  | "totalTokens"
  | "totalTokensFresh"
  | "inputTokens"
  | "outputTokens"
  | "lastCallOutputTokens"
  | "cacheRead"
  | "cacheWrite"
>;

function normalizeOptionalSessionTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value))
    : undefined;
}

function normalizeSessionTokenCount(value: unknown): number {
  return normalizeOptionalSessionTokenCount(value) ?? 0;
}

function addSessionTokenCounts(...values: unknown[]): number {
  let total = 0;
  for (const value of values) {
    const next = normalizeSessionTokenCount(value);
    if (next >= Number.MAX_SAFE_INTEGER - total) {
      return Number.MAX_SAFE_INTEGER;
    }
    total += next;
  }
  return total;
}

/** Project the persisted transcript at the start of its next provider turn. */
export function resolveSessionProjectedInputTokens(entry?: SessionProjectedUsage | null): number {
  const freshPromptTokens = resolveFreshSessionTotalTokens(entry);
  const legacyPromptTokens = addSessionTokenCounts(entry?.inputTokens, entry?.cacheRead, entry?.cacheWrite);
  const lastPromptTokens = freshPromptTokens ?? legacyPromptTokens;
  // totalTokens is the previous outgoing prompt and deliberately excludes its
  // completion. Add only the final call's output: outputTokens is accumulated
  // across tool-loop calls, whose earlier outputs are already in totalTokens.
  // Rows written before lastCallOutputTokens existed use that accumulated value
  // as a conservative upper bound until their next successful turn rewrites it.
  const lastCompletionTokens =
    normalizeOptionalSessionTokenCount(entry?.lastCallOutputTokens) ?? normalizeSessionTokenCount(entry?.outputTokens);
  if (freshPromptTokens === undefined && legacyPromptTokens === 0 && lastCompletionTokens > 0) {
    return Number.MAX_SAFE_INTEGER;
  }
  return addSessionTokenCounts(lastPromptTokens, lastCompletionTokens);
}

/** Whether a zero projection is measured rather than merely absent metadata. */
export function hasKnownSessionProjectedInputTokens(entry?: SessionProjectedUsage | null): boolean {
  return (
    resolveFreshSessionTotalTokens(entry) !== undefined ||
    normalizeSessionTokenCount(entry?.inputTokens) > 0 ||
    normalizeSessionTokenCount(entry?.cacheRead) > 0 ||
    normalizeSessionTokenCount(entry?.cacheWrite) > 0
  );
}

/**
 * The stored prompt measurement together with the model that produced it, in
 * the shape `resolveThreadSize` consumes.
 *
 * `measuredOn` is omitted when the snapshot predates provenance or was written
 * by an operation that only derives a bound. That omission is the honest
 * answer, not a gap to paper over: the resolver reports it and consumers stay
 * lenient rather than validating the number against the wrong model.
 */
export function resolveSessionThreadMeasurement(
  entry?: (SessionProjectedUsage & Pick<SessionEntry, "usageModelProvider" | "usageModel">) | null,
): { tokens: number; measuredOn?: { provider: string; model: string } } {
  const tokens = resolveSessionProjectedInputTokens(entry); // secret-scan-ok
  const provider = normalizeRuntimeField(entry?.usageModelProvider);
  const model = normalizeRuntimeField(entry?.usageModel);
  return provider && model ? { tokens, measuredOn: { provider, model } } : { tokens };
}

/**
 * True when the session's usage snapshot was produced by an account on a plan,
 * on this provider: an estimate from the snapshot's counts is then zero, as the
 * run was priced. A snapshot measured on another provider says nothing about
 * this one's account, so it does not count.
 */
export function sessionUsageOnAccountPlan(
  entry: Pick<SessionEntry, "usageAccountPlan" | "usageModelProvider"> | null | undefined,
  provider: string | undefined,
): boolean {
  if (entry?.usageAccountPlan !== true) {
    return false;
  }
  const measured = normalizeRuntimeField(entry.usageModelProvider)?.toLowerCase();
  const asked = normalizeRuntimeField(provider)?.toLowerCase();
  return measured === undefined || asked === undefined || measured === asked;
}

/** Clear transcript occupancy while preserving cost, model and routing metadata. */
export function invalidateSessionTokenUsage<T extends Partial<SessionEntry>>(entry: T): T & Partial<SessionEntry> {
  return {
    ...entry,
    inputTokens: undefined,
    outputTokens: undefined,
    lastCallOutputTokens: undefined,
    totalTokens: undefined,
    totalTokensFresh: false,
    cacheRead: undefined,
    cacheWrite: undefined,
    usageModelProvider: undefined,
    usageModel: undefined,
    usageAccountPlan: undefined,
  };
}

/** Reset fields that belong to one conversation while preserving user overrides. */
export function resetSessionConversationAccounting<T extends Partial<SessionEntry>>(
  entry: T,
): T & Partial<SessionEntry> {
  return {
    ...invalidateSessionTokenUsage(entry),
    ...fastModeAfterReset(entry),
    estimatedCostUsd: undefined,
    contextTokens: undefined,
    compactionCount: 0,
    memoryReminderNextAt: undefined,
    memoryReminderReplyCount: undefined,
    loadedTools: undefined,
    loadedSkills: undefined,
    // The hydration record is keyed by the compaction count, which restarts at
    // 0 here: one written at 0 would read as current in the new, empty window.
    hydrated: undefined,
    // Searched repository memory spaces belong to one conversation; a reset clears them.
    searchedRepos: undefined,
    // Harness account pins belong to one conversation; a reset lets the next
    // conversation pick fresh on the harness pool (unlike harnessKeys).
    harnessAccounts: undefined,
    // The line about a rule's model belongs to the conversation that started with it.
    ignoredRuleModel: undefined,
    // An after-compaction check hold belongs to one conversation; a reset clears it.
    postCompactionHold: undefined,
  };
}

/** Retain a safe upper bound after an operation that can only shrink context. */
export function createConservativeSessionTokenUsage(
  entry: SessionProjectedUsage,
  additionalTokens = 0,
): Partial<SessionEntry> {
  return {
    inputTokens: addSessionTokenCounts(resolveSessionProjectedInputTokens(entry), additionalTokens),
    outputTokens: undefined,
    lastCallOutputTokens: undefined,
    totalTokens: undefined,
    totalTokensFresh: false,
    cacheRead: undefined,
    cacheWrite: undefined,
    // Provenance is deliberately DROPPED here. What this writes is a derived
    // upper bound, not a provider measurement, so stamping a model would let a
    // consumer treat a bound as exact and refuse a switch on it. Without
    // provenance the thread size resolves to unknown, admission stays lenient
    // and the provider decides -- which is the intended behavior after a
    // rewind or fork until the snapshot is recalculated for real.
    usageModelProvider: undefined,
    usageModel: undefined,
    usageAccountPlan: undefined,
  };
}

/** Copy the occupancy snapshot for a transcript-preserving fork. */
export function copySessionTokenUsage(
  entry: SessionEntry,
): Pick<
  SessionEntry,
  | "inputTokens"
  | "outputTokens"
  | "lastCallOutputTokens"
  | "totalTokens"
  | "totalTokensFresh"
  | "cacheRead"
  | "cacheWrite"
  | "usageModelProvider"
  | "usageModel"
  | "usageAccountPlan"
> {
  return {
    inputTokens: entry.inputTokens,
    outputTokens: entry.outputTokens,
    lastCallOutputTokens: entry.lastCallOutputTokens,
    totalTokens: entry.totalTokens,
    totalTokensFresh: entry.totalTokensFresh,
    cacheRead: entry.cacheRead,
    cacheWrite: entry.cacheWrite,
    // A full fork copies the transcript verbatim, so the measurement stays
    // valid and must keep the model that took it.
    usageModelProvider: entry.usageModelProvider,
    usageModel: entry.usageModel,
    usageAccountPlan: entry.usageAccountPlan,
  };
}

export function isSessionTotalTokensFresh(
  entry?: Pick<SessionEntry, "totalTokens" | "totalTokensFresh"> | null,
): boolean {
  return resolveFreshSessionTotalTokens(entry) !== undefined;
}

export type GroupKeyResolution = {
  key: string;
  channel?: string;
  id?: string;
  chatType?: SessionChatType;
};

/**
 * The session's last request the provider measured: when it started, where it
 * went and how large it was. The provider's cache for it counts from its start.
 */
export type SessionLastRequest = {
  /** Epoch milliseconds: the reply's timestamp, which is set before its request is sent. */
  startedAt: number;
  provider: string;
  model: string;
  /** The model's API, which with the provider and model gives the route's cache lifetime. */
  api?: string;
  /** The account it was sent on, by profile id. */
  authProfileId?: string;
  /** The provider's count of the request's prompt: input, cache reads and cache writes. */
  promptTokens: number;
};

/** Why a session's account last moved (`SessionEntry.authProfileMove`). */
export type SessionAccountMoveCause =
  | "limit"
  | "cache_cold"
  | "plan_stop"
  | "compaction"
  | "unavailable"
  | "back_to_plan"
  | "started_in_place";

/** A session's move from one account to another, and when (epoch ms). */
export type SessionAccountMove = {
  from: string;
  to: string;
  at: number;
  cause: SessionAccountMoveCause;
  /** The accounts left on earlier moves, newest first (`account-move.ts`): a chat goes back only to a plan among them. */
  leftBefore?: string[];
  /** The plans the chat left for an account that bills per use, by profile id (`agents/auth-profiles/plan-reset.ts`). */
  plans?: Record<string, PlanDeparture>;
};

/** How often a chat left a plan for an account that bills per use, when it last did, and when the plan resets, if known. */
export type PlanDeparture = { left: number; at: number; resetsAt?: number };

/**
 * The account a harness session's key is on, for one provider, and when the pool last wrote it (epoch ms). With
 * `conversation`, the harness's own conversation id the pin was made for (account placement part 5: Claude Code's
 * session id); absent for a harness pinned by its key alone (Codex, and every harness whose id is not proven).
 */
export type SessionHarnessAccount = {
  profileId: string;
  at: number;
  conversation?: string;
  /** The accounts the session fell over from on its way here, newest first: it goes back only to a plan among them. */
  left?: string[];
  /** As on a chat's own move (`SessionAccountMove`). */
  plans?: Record<string, PlanDeparture>;
};

/**
 * A session's last measured turn as its row stores it. `turn` is the run's
 * parameters less its input, its delivery and the configuration
 * (run/session-last-turn.ts), plain data; its skills snapshot is left out when
 * it is the row's own, and read back from the row.
 */
export type StoredSessionLastTurn = {
  /** The transcript it was recorded for. */
  sessionId: string;
  turn: Record<string, unknown>;
  /** The turn ran on the row's own skills snapshot, which is not stored twice. */
  skillsSnapshotFromRow?: true;
  request: SessionLastRequest;
};

/**
 * Recorded on a session row when an idle compaction check fails, so a gateway
 * restart or config re-arm does not retry the same request until a new turn
 * replaces `lastTurn`. Cleared when the next turn persists.
 */
export type StoredIdleCompactionFailure = {
  at: number;
  lastRequestStartedAt: number;
  step: string;
  reason: string;
  error?: string;
  route?: string;
  episodeId?: string;
};

/** A turn's start as its row stores it: its transcript, and its origin and scheduled jobs, absent when it had none. */
export type StoredSessionTurnStart = {
  sessionId: string;
  /**
   * The id the run minted as the turn started, stamped on the user-role messages it persists too
   * (`sessions/turn-start-transcript.ts`): after a restart the row's start counts only when the transcript's latest
   * turn carries the same id.
   */
  turnStartId?: string;
  origin?: string;
  scheduledJobs?: string[];
  scheduledJobMakers?: Record<string, { writtenBy?: "operator"; makerSessionKey?: string; timer?: true }>;
};

export type SessionSkillSnapshot = {
  prompt: string;
  skills: Array<{ name: string; primaryEnv?: string; requiredEnv?: string[] }>;
  /** Normalized agent-level filter used to build this snapshot; undefined means unrestricted. */
  skillFilter?: string[];
  resolvedSkills?: Skill[];
  version?: number;
  /**
   * Player One project whose skill library was folded into this snapshot; undefined
   * means none was. Part of the cache key (#657) -- see `SkillSnapshot`, which
   * this mirrors.
   */
  projectId?: string;
};

export type SessionSystemPromptReport = {
  source: "run" | "estimate";
  generatedAt: number;
  sessionId?: string;
  /** The agent's type as this chat was last told it (`agents/prompt/agent-type-line.ts`). */
  agentType?: string;
  sessionKey?: string;
  provider?: string;
  model?: string;
  workspaceDir?: string;
  bootstrapMaxChars?: number;
  bootstrapTotalMaxChars?: number;
  bootstrapTruncation?: {
    warningMode?: "off" | "once" | "always";
    warningShown?: boolean;
    promptWarningSignature?: string;
    warningSignaturesSeen?: string[];
    truncatedFiles?: number;
    nearLimitFiles?: number;
    totalNearLimit?: boolean;
  };
  sandbox?: {
    mode?: string;
    sandboxed?: boolean;
  };
  systemPrompt: {
    chars: number;
    projectContextChars: number;
    nonProjectContextChars: number;
  };
  injectedWorkspaceFiles: Array<{
    name: string;
    path: string;
    missing: boolean;
    rawChars: number;
    injectedChars: number;
    truncated: boolean;
  }>;
  skills: {
    promptChars: number;
    entries: Array<{ name: string; blockChars: number }>;
  };
  tools: {
    listChars: number;
    schemaChars: number;
    entries: Array<{
      name: string;
      summaryChars: number;
      schemaChars: number;
      propertiesCount?: number | null;
    }>;
  };
};

export const DEFAULT_IDLE_MINUTES = 0;

/** A routing rule's model that a harness chat did not start on (`SessionEntry.ignoredRuleModel`); refs are `provider/model`. */
export type IgnoredRuleModel = {
  harness: HarnessId;
  /** The model the rule names. */
  model: string;
  /** The agent's own model when the chat started; absent when it had none. */
  agentModel?: string;
};
