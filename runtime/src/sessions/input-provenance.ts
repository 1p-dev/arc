import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isMessageOrigin, type MessageOrigin } from "./message-origin.js";
import {
  buildFlowModelMarker,
  buildHttpApiModelMarker,
  FLOW_SOURCE_CHANNEL,
  type FlowInputSource,
  type HostedChatLocalAuthor,
  type HttpApiApp,
  type HttpApiSourceChannel,
  isHttpApiSourceChannel,
  isLocalAppSourceChannel,
  localAppModelMarker,
  normalizeFlowInputSource,
  normalizeHostedChatLocalAuthor,
  normalizeHttpApiApp,
  isAcpHarnessSessionPeerId,
  MCP_HARNESS_CHANNEL,
  normalizeTeamChatRemoteAuthor,
  type TeamChatRemoteAuthor,
} from "./remote-author.js";
import { normalizeTeamChatCausalChain, type TeamChatCausalChain } from "./team-chat-causal-chain.js";
import {
  mergeScheduledJobsCarriers,
  normalizeScheduledJobsCarrier,
  type ScheduledJobMakers,
  type ScheduledJobsCarrier,
  type ScheduledJobsStamp,
} from "./turn-scheduled-jobs.js";

/**
 * Where a turn's input came from, as the one vocabulary every reader compares
 * against.
 *
 * `remote_peer` is an A2A peer on another Player One instance, and it is a fourth
 * kind rather than a reuse of either neighbour. Not `external_user`: that kind
 * is the flag `chat.send` reads to suppress a session's owner-authority
 * inheritance, and it is also what the external-user activity index and the
 * auto-titler take as "a human typed this into the dashboard". Not
 * `inter_session`: the UI and the team-chat context builder read that kind as
 * "another LOCAL agent sent this", and a peer is not a local session. A remote
 * peer must be false for both readings, which is exactly what a fourth kind is.
 */
export const INPUT_PROVENANCE_KIND_VALUES = [
  "external_user",
  "inter_session",
  "internal_system",
  "remote_peer",
] as const;

export type InputProvenanceKind = (typeof INPUT_PROVENANCE_KIND_VALUES)[number];

export type InputProvenance = {
  kind: InputProvenanceKind;
  originSessionId?: string;
  sourceSessionKey?: string;
  sourceChannel?: string;
  sourceTool?: string;
  continuationId?: string;
  /**
   * Who said it on the other instance. Only ever set for `remote_peer`.
   *
   * It rides here because this is already the field that answers "where did
   * this turn come from", it is already persisted on the user message, and it
   * already reaches the provider boundary on every later request -- so one
   * addition attributes a peer's words live, on replay and in the UI, with no
   * second carrier to keep in step. `sessions/remote-author.ts` owns what it
   * means and how it is rendered; it is attribution and never authority.
   *
   * WHO MAY SET IT. The field IS on the wire schema
   * (`gateway/protocol/schema/primitives.ts`), because the same schema
   * validates the runtime's own in-process dispatch and an A2A turn that has
   * to WAKE an idle agent goes through it. Two guards stand in its place: the
   * `agent` method refuses it from any connection without
   * `allowRemoteAuthorAttribution`, whose only grantor is a validated durable
   * session-input row, and the queue binding refuses to WRITE such a row
   * unless the caller came through the A2A door
   * (`gateway/session-input-runtime.ts`). An earlier version of this
   * paragraph said the field was absent from the wire schema, which stopped
   * being true on 2026-09-20.
   */
  remoteAuthor?: TeamChatRemoteAuthor;
  /**
   * The owner of this instance, writing privately in a chat another instance
   * opened. Only ever set for `external_user`, and only through the one door
   * `sessions/remote-author.ts` names; it is attribution and never authority.
   */
  localAuthor?: HostedChatLocalAuthor;
  /**
   * The flow that wrote this turn (#770). Only ever set for `internal_system`
   * with `sourceChannel: "flow"`; `sessions/remote-author.ts` owns what it means
   * and its tag. Attribution, never authority.
   */
  flow?: FlowInputSource;
  /**
   * The name an app on the API gives itself, as it says. Only ever set for
   * `external_user` from one of the two HTTP surfaces; `sessions/remote-author.ts`
   * owns what it means and how it is cleaned. Display only: never authority,
   * never a contact, never trusted. Not on the wire schema: only the /v1
   * handlers write it, in-process.
   */
  app?: HttpApiApp;
  /**
   * Where the message came from (`sessions/message-origin.ts`), set once where
   * it entered and copied, never recomputed, onto every message one session
   * sends another on its behalf. Persisted on the user message with the rest,
   * so a stored turn replays with it.
   */
  origin?: MessageOrigin;
  /**
   * The scheduled jobs the message was sent on behalf of, by id: the sending
   * turn's (`sessions/turn-scheduled-jobs.ts`), copied as `origin` is. It only
   * ever adds jobs whose maker a harness rule judges, so a caller stating one
   * can only be refused more.
   */
  scheduledJobs?: string[];
  /**
   * And by id, the maker the runtime stamped on each job as it fired
   * (`sessions/turn-scheduled-jobs.ts`), copied with the ids. A stamp lets a
   * turn through, so unlike an id it is the runtime's alone: the `agent`
   * method refuses it from any connection that may not state an origin.
   */
  scheduledJobMakers?: ScheduledJobMakers;
  /**
   * The session that sent a teammate message or a steer to a coding harness, as the runtime vouches for it: the door
   * that delivers the harness's prompt lets it in only when that session may drive too, by the inside rule
   * (`agents/tools/policy/operator-devices.ts`, `insideSessionMayDrive`). Only the runtime states it: the `agent` and
   * `chat.send` methods refuse it from any other caller, as they refuse an origin.
   */
  driverSessionKey?: string;
  /**
   * Owner authority was withheld on the sending turn (`sessions/message-origin.ts`),
   * carried across hops so an `inter_session` or runtime-notice hop keeps its inside
   * origin without regaining owner-only rights. Only the runtime states it.
   */
  ownerAuthorityWithheld?: true;
  /**
   * The team-chat chain a harness session's report to its starter continues
   * (`sessions/team-chat-turn-chain.ts`): the harness turn's own, one hop on.
   * The turn the report starts, or the running turn it joins, counts its sends
   * on it, so a starter and its harness answering each other stop at the loop
   * limit as two agents do. Only on `remote_peer`; it can only bring the limit
   * nearer.
   */
  chain?: TeamChatCausalChain;
};

/**
 * A harness session's report to the session that started it, stamped with its
 * turn's origin (`gateway/server-methods/chat-send-harness.ts`): a
 * `remote_peer` message from a peer naming an ACP session, carrying an origin,
 * which the attributed-peer door takes from such a peer alone
 * (`assertAttributedPeerInput`). It comes from another session of this
 * installation, as a teammate's message does. A report sent between turns
 * carries none and is judged at its door, as before.
 */
export function isHarnessSessionReport(provenance: InputProvenance | undefined): boolean {
  return provenance?.origin !== undefined && isHarnessSessionInput(provenance);
}

/**
 * Whether a turn's input is a message another session sent: a `teammate` or session send, or a harness session's
 * report. The scheduled jobs it carries are its sender's: they judge the turn it wakes, and go no further (A-1125-28).
 */
export function isReceivedSessionMessage(provenance: InputProvenance | undefined): boolean {
  return provenance?.kind === "inter_session" || isHarnessSessionReport(provenance);
}

/** The source tool of a helper's first task a person typed (`/subagents spawn`): their own words, not an agent's. */
export const SUBAGENTS_COMMAND_SOURCE_TOOL = "subagents_command";

/**
 * Whether an agent in another session wrote the message. The runtime's own reminders and resumes name no session they
 * came from, or the chat's own (`runtimeNoticeInputProvenance`).
 */
export function isOtherAgentsMessage(provenance: InputProvenance | undefined, sessionKey: string | undefined): boolean {
  const source = provenance?.kind === "inter_session" ? provenance.sourceSessionKey?.trim() : undefined;
  const named = source && source !== sessionKey?.trim() && provenance?.sourceTool !== SUBAGENTS_COMMAND_SOURCE_TOOL;
  return Boolean(named) || isHarnessSessionReport(provenance);
}

/**
 * The scheduled jobs a run carries of its own: its job's run, a timer's or a scheduled event's entry, never those of a
 * message another session sent it (`isReceivedSessionMessage`). What a turn records of itself, for an entry that
 * continues it, is this (A-1125-28).
 */
export function ownScheduledJobsOfRun(
  run: ScheduledJobsCarrier & { inputProvenance?: InputProvenance },
): ScheduledJobsStamp {
  return mergeScheduledJobsCarriers(isReceivedSessionMessage(run.inputProvenance) ? undefined : run.inputProvenance, {
    scheduledJobs: run.scheduledJobs,
    scheduledJobMakers: run.scheduledJobMakers,
  });
}

/**
 * A message from a harness session this installation runs (`agent:<id>:acp:<uuid>`, here or on a paired computer),
 * through the harness door: `remote_peer` on the MCP channel, its peer id naming the session
 * (`buildHarnessSessionRemoteAuthor`). Only that door writes such a peer id: the A2A door refuses the `mcp:`
 * namespace (`gateway/session-input-runtime.ts`), the `agent` method takes a remote author only from the durable
 * queue's own dispatch, and the speaker is the session the credential was bound to, never a parameter.
 */
function isHarnessSessionInput(provenance: InputProvenance | undefined): boolean {
  return (
    provenance?.kind === "remote_peer" &&
    provenance.sourceChannel === MCP_HARNESS_CHANNEL &&
    isAcpHarnessSessionPeerId(provenance.remoteAuthor?.peerId)
  );
}

/**
 * The provenance with its origin stamped, unless it already carries one: a
 * stamp is set once and never rewritten.
 */
export function stampInputProvenanceOrigin(
  provenance: InputProvenance,
  origin: MessageOrigin | undefined,
): InputProvenance {
  if (provenance.origin !== undefined || origin === undefined) {
    return provenance;
  }
  return { ...provenance, origin };
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function isInputProvenanceKind(value: unknown): value is InputProvenanceKind {
  return typeof value === "string" && (INPUT_PROVENANCE_KIND_VALUES as readonly string[]).includes(value);
}

/** The refusal for a caller that says its message came from another session (`kind: "inter_session"`). */
export const INTER_SESSION_NOT_STATED = "A message from another session is sent by the runtime, not by this caller.";

/** The refusal for a caller that states a harness driver (`InputProvenance.driverSessionKey`). */
export const HARNESS_DRIVER_NOT_STATED = "A message's harness driver is stamped by the runtime, not by this caller.";

/**
 * The fields a caller the runtime does not vouch for may state of its message's provenance: an external user's, with
 * the session, channel and tool it came through, and nothing else (T-inside-rule, item 13). Every other kind (another
 * session's, the runtime's own entry, a peer's) and every other field (an origin, scheduled jobs and their makers, a
 * harness driver, an author, a flow, an app, a chain, a continuation) is the runtime's to stamp.
 */
const CLIENT_STATED_PROVENANCE_FIELDS: ReadonlySet<string> = new Set([
  "kind",
  "originSessionId",
  "sourceChannel",
  "sourceTool",
]);

/**
 * Pure. Why a provenance a caller the runtime does not vouch for states is refused, or undefined when it may state it:
 * none at all, or an external user's of the allowed fields. The one rule every door a client reaches asks
 * (`agent`, `chat.send`); the peer doors hold their own shape (`gateway/session-input-runtime.ts`).
 */
export function clientStatedProvenanceRefusal(provenance: unknown): string | undefined {
  if (provenance === undefined) {
    return undefined;
  }
  if (!provenance || typeof provenance !== "object" || Array.isArray(provenance)) {
    return "a message's provenance must be an object.";
  }
  const record = provenance as Record<string, unknown>;
  const extra = Object.keys(record).filter(
    (key) => record[key] !== undefined && !CLIENT_STATED_PROVENANCE_FIELDS.has(key),
  );
  if (extra.length > 0) {
    return `a caller states only an external user's kind, session, channel and tool; ${extra.toSorted().join(", ")} are the runtime's to stamp.`;
  }
  if (record.kind !== "external_user") {
    return "a caller's message is an external user's; any other kind of provenance is the runtime's to stamp.";
  }
  return undefined;
}

export function normalizeInputProvenance(value: unknown): InputProvenance | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (!isInputProvenanceKind(record.kind)) {
    return undefined;
  }
  return {
    kind: record.kind,
    originSessionId: normalizeOptionalString(record.originSessionId),
    sourceSessionKey: normalizeOptionalString(record.sourceSessionKey),
    sourceChannel: normalizeOptionalString(record.sourceChannel),
    sourceTool: normalizeOptionalString(record.sourceTool),
    continuationId: normalizeOptionalString(record.continuationId),
    // Only on the kind that can have one: an author on any other kind is a
    // caller trying to attribute a local turn to somebody remote.
    remoteAuthor: record.kind === "remote_peer" ? normalizeTeamChatRemoteAuthor(record.remoteAuthor) : undefined,
    // And the mirror of it: the owner is a local person or is nobody.
    localAuthor: record.kind === "external_user" ? normalizeHostedChatLocalAuthor(record.localAuthor) : undefined,
    // A flow is platform input, so its block rides only the platform's kind.
    flow: record.kind === "internal_system" ? normalizeFlowInputSource(record.flow) : undefined,
    // An app's own name rides only an app's turn on the API, re-cleaned on every read.
    app:
      record.kind === "external_user" && isHttpApiSourceChannel(record.sourceChannel)
        ? normalizeHttpApiApp(record.app)
        : undefined,
    ...(isMessageOrigin(record.origin) ? { origin: record.origin } : {}),
    ...normalizeScheduledJobsCarrier(record),
    ...(record.kind === "inter_session" && normalizeOptionalString(record.driverSessionKey)
      ? { driverSessionKey: normalizeOptionalString(record.driverSessionKey) }
      : {}),
    ...(record.ownerAuthorityWithheld === true ? { ownerAuthorityWithheld: true as const } : {}),
    ...chainStamp(record.kind === "remote_peer" ? normalizeTeamChatCausalChain(record.chain) : undefined),
  };
}

function chainStamp(chain: TeamChatCausalChain | undefined): { chain?: TeamChatCausalChain } {
  return chain ? { chain } : {};
}

/**
 * The provenance of a plain message the runtime itself puts into a chat: a
 * reminder, a resume prompt, a stop, a helper's first task.
 *
 * It has to be declared. The `agent` method classes a call that declares
 * nothing as `external_user` whenever its client holds the operator write
 * scope: the runtime's own in-process client does, and a nested dispatch can
 * carry the person's own connection. Only the caller knows which it is. An
 * undeclared notice is recorded as a person writing: `lastExternalUserAt` is
 * set, the operator reads as engaged (`sessions/operator-engagement.ts`), and
 * a helper's chat becomes the web chat for good (`routing/turn-surface.ts`).
 *
 * `inter_session`, as the task-event wake and a manager's steer already are
 * (`jobs/orchestrator/coordinator-wake.ts`, `agents/subagent-control.ts`): the
 * row is still a turn's input to every reader, and none takes it for the
 * operator's. Not `internal_system`, which readers take for a system entry:
 * no conversation, no turn of its own, and nothing a fallback model acts on.
 *
 * `sourceSessionKey` only when a session really sent it and its message may
 * lift the chat's halt, as a manager's does
 * (`gateway/session-lifecycle-state.ts`): a helper's first task, never a stop
 * or a reminder.
 */
export function runtimeNoticeInputProvenance(
  sourceTool: string,
  sourceSessionKey?: string,
  origin?: MessageOrigin,
): InputProvenance {
  return {
    kind: "inter_session",
    ...(sourceSessionKey ? { sourceSessionKey } : {}),
    sourceTool,
    ...(origin ? { origin } : {}),
  };
}

export function applyInputProvenanceToUserMessage(
  message: AgentMessage,
  inputProvenance: InputProvenance | undefined,
): AgentMessage {
  if (!inputProvenance) {
    return message;
  }
  if ((message as { role?: unknown }).role !== "user") {
    return message;
  }
  const existing = normalizeInputProvenance((message as { provenance?: unknown }).provenance);
  if (existing) {
    return message;
  }
  return {
    ...(message as unknown as Record<string, unknown>),
    provenance: inputProvenance,
  } as unknown as AgentMessage;
}

export function isInterSessionInputProvenance(value: unknown): boolean {
  return normalizeInputProvenance(value)?.kind === "inter_session";
}

/**
 * True when this input came from a peer outside this installation: an
 * authenticated A2A peer on another instance, a share member, or a coding
 * harness calling in with an API key.
 *
 * NOT A HARNESS SESSION OF THIS INSTALLATION. A harness agent's session Player
 * One runs, here or on a paired computer, reports to the session that started
 * it through the same attributed door, so its message carries the same kind
 * (`isHarnessSessionInput`). It is one of this installation's own sessions, as
 * a teammate is, and its report carries the origin of the turn it was sent in
 * (Frank, 22 Nov 2026: a harness's turn messages keep the operator's
 * standing). Read as a remote peer, the turn it started lost the `machines`
 * tool and the subagent tree's reach on mai (23 Nov 2026, `evt=machines-refused
 * reason=remote-peer` on a reply from a Codex harness agent). Its words are
 * still never commands (`inputProvenanceAllowsCommands`), and never the
 * operator's.
 *
 * It never confers local authority: `senderIsExternalUser` is minted only from
 * a declared `external_user`, so a remote peer can neither claim nor inherit
 * the session's owner authority, and that is asserted rather than assumed.
 */
export function isRemotePeerInputProvenance(value: unknown): boolean {
  const provenance = normalizeInputProvenance(value);
  return provenance?.kind === "remote_peer" && !isHarnessSessionInput(provenance);
}

const NON_COMMAND_ORIGINS: ReadonlySet<MessageOrigin> = new Set(["cron", "hook", "api", "remote"]);

/**
 * May this turn's text act as a command? The one rule (#773, hardened in T-1205).
 *
 * An inline `/model`, `/think`, `/fast`, `/verbose`, `/elevated`, `/reasoning`,
 * standalone slash commands, and the agent library's own slash layer (a `/skill:`
 * or a prompt template) each read a turn's text as an instruction to the runtime
 * rather than as words to the model. That belongs strictly to authentic human
 * `external_user` turns — never to `inter_session`, `internal_system`, `remote_peer`,
 * cron/hook/api/remote origins, scheduled-job runs, or HTTP API apps.
 *
 * DECIDED BY WHO SPOKE, never by wording or by the connection's scope. The owner
 * writing privately in a chat another instance opened is `external_user`
 * (`A2A_HOSTED_OWNER_PROVENANCE`) from no HTTP surface, and the operator's live
 * voice call carries no provenance, so both keep their commands.
 */
export function inputProvenanceAllowsCommands(value: unknown): boolean {
  if (value === undefined || value === null) {
    return true;
  }
  const provenance = normalizeInputProvenance(value);
  if (!provenance) {
    return false;
  }
  if (provenance.kind !== "external_user") {
    return false;
  }
  if (readHttpApiSourceChannel(provenance)) {
    return false;
  }
  if (provenance.origin && NON_COMMAND_ORIGINS.has(provenance.origin)) {
    return false;
  }
  if (provenance.scheduledJobs && provenance.scheduledJobs.length > 0) {
    return false;
  }
  return true;
}

/** The author of a remote peer's message, for a reader that renders it. */
export function readRemotePeerAuthor(value: unknown): TeamChatRemoteAuthor | undefined {
  const provenance = normalizeInputProvenance(value);
  return provenance?.kind === "remote_peer" ? provenance.remoteAuthor : undefined;
}

/**
 * The OpenAI-compatible surface an app's message came through, or undefined.
 *
 * `external_user` with one of the two HTTP surfaces as its channel, which is
 * exactly what `gateway/http-api-provenance.ts` writes; the kind is the one
 * every reader already gave such a row, so only who it is said to be changes.
 */
export function readHttpApiSourceChannel(value: unknown): HttpApiSourceChannel | undefined {
  const provenance = normalizeInputProvenance(value);
  return provenance?.kind === "external_user" && isHttpApiSourceChannel(provenance.sourceChannel)
    ? provenance.sourceChannel
    : undefined;
}

/** The name an app on the API gave itself, or undefined. Display only. */
export function readHttpApiApp(value: unknown): HttpApiApp | undefined {
  const provenance = normalizeInputProvenance(value);
  return provenance && readHttpApiSourceChannel(provenance) ? provenance.app : undefined;
}

/**
 * The flow that wrote this turn, or undefined (#770): `internal_system` from
 * the flow channel with the flow named, which is what
 * `gateway/player-one-registrations/flowRuntimeGateway.ts` writes.
 */
export function readFlowInputSource(value: unknown): FlowInputSource | undefined {
  const provenance = normalizeInputProvenance(value);
  return provenance?.kind === "internal_system" && provenance.sourceChannel === FLOW_SOURCE_CHANNEL
    ? provenance.flow
    : undefined;
}

/**
 * The tag for a user-role turn a local source wrote that is not a person, or
 * undefined when the provenance names none. One reader for the annotator and
 * the history formatter, so the two cannot disagree about whose words a row is.
 *
 * An app the owner opened writes on the Arc apps' channel with the operator's
 * origin: it is the operator talking, so it has no tag.
 */
export function localSourceModelMarker(value: unknown): string | undefined {
  if (readHttpApiSourceChannel(value)) {
    return buildHttpApiModelMarker(readHttpApiApp(value));
  }
  const provenance = normalizeInputProvenance(value);
  if (
    provenance?.kind === "external_user" &&
    provenance.origin !== "operator" &&
    isLocalAppSourceChannel(provenance.sourceChannel)
  ) {
    return localAppModelMarker(provenance.sourceChannel);
  }
  const flow = readFlowInputSource(value);
  return flow ? buildFlowModelMarker(flow) : undefined;
}

/** True when this is the owner's private message in a chat another instance opened. */
export function isHostedOwnerInputProvenance(value: unknown): boolean {
  return normalizeInputProvenance(value)?.localAuthor?.kind === "owner";
}

export function isToolsLoadContinuationInputProvenance(value: unknown): boolean {
  const provenance = normalizeInputProvenance(value);
  return provenance?.kind === "internal_system" && provenance.sourceTool === "tools_load";
}

export function hasInterSessionUserProvenance(message: { role?: unknown; provenance?: unknown } | undefined): boolean {
  if (!message || message.role !== "user") {
    return false;
  }
  return isInterSessionInputProvenance(message.provenance);
}
