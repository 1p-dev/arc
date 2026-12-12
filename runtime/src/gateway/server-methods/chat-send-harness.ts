import { isA2aHostedChat } from "../../a2a/conversation/admission.js";
import { recordSessionParticipant } from "../../a2a/conversation/participants.js";
import { describeA2aExecutionRefusal, resolveA2aExecution } from "../../a2a/dispatch/remote-execution.js";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { isAuthorizedSessionAgent } from "../../agents/session-agent-authority.js";
import { loadConfig } from "../../config/config.js";
import type { SessionParticipant } from "../../config/sessions/types.js";
import { isEngramAgentId } from "../../engram/runtime-policy.js";
import { findChannelContactRef, touchContactLastSeen } from "../../flowdown/runtime/contacts.js";
import {
  type MessageOrigin,
  moreOutsideOrigin,
  type TurnOrigin,
  turnProvenanceStamp,
} from "../../sessions/message-origin.js";
import {
  buildHarnessSessionRemoteAuthor,
  buildMcpHarnessRemoteAuthor,
  MCP_HARNESS_CHANNEL,
  MCP_HARNESS_SOURCE_TOOL,
  mcpHarnessPeerId,
  type TeamChatRemoteAuthor,
} from "../../sessions/remote-author.js";
import { resolveSendPolicy } from "../../sessions/send-policy.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { readSessionOrigin } from "../../sessions/session-origin.js";
import type { TeamChatCausalChain } from "../../sessions/team-chat.js";
import { type ApiKeyCaller, callerHasScope } from "../api-key-caller.js";
import {
  buildInlineUserTurnRejectionDetails,
  formatAgentInlineUserTurnRejection,
  getInlineUserTurnRejection,
} from "../inline-user-turn-limit.js";
import { ErrorCodes, type ErrorShape, errorShape } from "../protocol/index.js";
import { deliverAttributedPeerSessionInput } from "../session-input-runtime.js";
import { loadSessionEntry } from "../session-utils.js";
import { readChatHistoryPageAsync } from "./chat-history-page.js";
import {
  createHarnessModelDeps,
  drawHarnessModelNotice,
  parseHarnessModelCommand,
  readHarnessModelChat,
  runHarnessModelCommand,
} from "./chat-send-harness-model.js";
import { sanitizeChatSendMessageInput } from "./chat-send-sanitize.js";

/**
 * `chat.send` for a coding harness calling through `/mcp` with its API key
 * (private-repo/1p/plans/easy-mcp/PLAN.md, "Harness messages").
 *
 * A HARNESS'S WORDS ARE NEVER THE OPERATOR'S. The operator's own send runs the
 * turn directly, under the operator's authority and as the operator's words.
 * A harness's goes through the attributed-peer door instead
 * (`deliverAttributedPeerSessionInput`, principal `mcp`), so it lands in the
 * durable queue as `remote_peer` with the harness named, and everything below
 * the door treats it as it treats a connected instance's message: the `agent`
 * method's attribution gate, the owner resolver, the model's tag and the
 * chat's card. The author comes from the key the request arrived with, never
 * from a parameter.
 *
 * NOT INTO A RUNNING OWNER TURN UNLESS THE OPERATOR SAID SO. A steered message
 * joins a run whose tools were fixed when it started, so a harness steered
 * into the operator's running turn would reach the owner's tools. A key
 * without `mcp.owner` delivers `defer` (its own turn, after the running one);
 * a key with it delivers `interrupt`. A harness SESSION reporting to the
 * session that started it (`sendHarnessSessionReport`) interrupts too, but not
 * into an owner turn: a run that holds the owner's authority refuses the steer
 * (`refuseOwnerTurn`, `agents/steering.ts`) and the report takes a turn of its
 * own behind it, with the owner's tools stripped. Idle, or in a turn that is
 * not the owner's, it is delivered at once. THE DEFAULT, set by the review of
 * 2026-11-14 and for the operator to overrule: steering a harness's words into
 * an owner turn would put them in front of a model holding the owner's tools,
 * and a harness reads untrusted repo and web content.
 *
 * NO REDIRECTS AND ONE COMMAND. The chat must exist under the key given: an
 * alias never resolves, and a missing chat is refused rather than falling
 * back to main. A message that looks like a command is delivered as text,
 * because nothing on this path parses one (`agent.ts` skips its directive and
 * reset parsing for a harness turn). The one exception is a message that is
 * only `/model` or `/model <provider/model>` from a key the operator gave
 * `mcp.model`, about a chat it started or was given: it is answered here with
 * one line in the chat and never queued (`chat-send-harness-model.ts`, which
 * holds every condition).
 *
 * A HARNESS SESSION PLAYER ONE STARTED goes through the same door to the one
 * chat it may reach, the session that started it (`sendHarnessSessionReport`,
 * the `manager_respond` tool), named as that session. Its message carries the
 * origin of the harness turn it was sent in, as any session's message carries
 * its sending turn's; a key's harness states none, and the door judges it.
 *
 * The answer carries the chat's cursor at acceptance (`latestSeq` as
 * `chat.history.page` counts it), read before the delivery, so a read `after`
 * it returns the harness's message and the reply that follows.
 */

/** `handled`: the message was a command the door answered itself, so nothing was queued. */
export type HarnessChatSendStatus = "started" | "queued" | "duplicate" | "handled";

export type HarnessChatSendPayload = {
  status: HarnessChatSendStatus;
  sessionKey: string;
  /** `latestSeq` at acceptance: pass it as `chat.history.page`'s `after`. */
  cursor: number;
  /** For a `handled` message: the sentence the chat shows for it. */
  notice?: string;
};

export type HarnessChatSendOutcome = { ok: true; payload: HarnessChatSendPayload } | { ok: false; error: ErrorShape };

export type HarnessChatSendParams = {
  caller: ApiKeyCaller;
  sessionKey: string;
  message: string;
  idempotencyKey: string;
  attachments?: unknown[];
};

export type HarnessChatSendDeps = {
  /** `chat.ts`'s own message sanitiser, so a harness's text is cleaned exactly as a person's. */
  sanitize: (message: string) => { ok: true; message: string } | { ok: false; error: string };
  /** A run is active or queued for the chat: the message waits (or joins) rather than starts. */
  isChatBusy: (sessionKey: string) => boolean;
  /** The gateway's model catalogue, for a `/model` command. */
  loadModelCatalog?: () => Promise<ReadonlyArray<{ provider: string; id: string }>>;
  log?: { warn: (message: string) => void };
};

function refuse(message: string, reason: string): HarnessChatSendOutcome {
  return { ok: false, error: errorShape(ErrorCodes.INVALID_REQUEST, message, { details: { reason } }) };
}

/** The idempotency key on the queue: scoped to the key, so two harnesses never collide. */
export function harnessIdempotencyKey(keyId: string, clientKey: string): string {
  return `mcp:${keyId}:${clientKey}`;
}

/**
 * The harness as one of the chat's participants, so its contact tag, name and
 * face resolve in this chat (`a2a/conversation/speaker-label.ts`,
 * `session.participants.get`). `channelId` is the contact's `mcp` channel row,
 * which is what the tag's ✓ reads; the directory is asked for it, and a
 * directory that cannot answer costs the ✓, never the message. The same read
 * says when the harness was last heard from, so its contact's `lastSeenAt`
 * moves at most once a minute and never holds the message.
 */
function harnessParticipant(caller: ApiKeyCaller): SessionParticipant {
  const peerId = mcpHarnessPeerId(caller.keyId);
  let contact: { contactId: string; channelId?: string; isAgent: boolean } = {
    contactId: caller.contactId,
    isAgent: true,
  };
  try {
    const ref = findChannelContactRef({ channel: MCP_HARNESS_CHANNEL, address: caller.keyId });
    if (ref) {
      contact = { contactId: ref.contactId, channelId: ref.channelId, isAgent: ref.isAgent };
      void touchContactLastSeen(ref.contactId, ref.lastSeenAt).catch(() => undefined);
    }
  } catch {
    // The contact id the key carries still names the harness.
  }
  return {
    id: peerId,
    speaker: peerId,
    kind: "agent",
    displayName: caller.displayName,
    peerId,
    contactId: contact.contactId,
    ...(contact.channelId ? { channelId: contact.channelId } : {}),
    isAgent: contact.isAgent,
  };
}

async function readCursor(sessionKey: string): Promise<number> {
  const page = await readChatHistoryPageAsync({ sessionKey, limit: 1, after: Number.MAX_SAFE_INTEGER });
  return page.ok ? page.payload.latestSeq : 0;
}

/**
 * Who a harness message is from, as the door delivers it: a harness's key
 * (`chat.send` through `/mcp`), or a harness session Player One started
 * reporting to its starter (`sendHarnessSessionReport`). Built by the callers
 * below from what authenticated the request, never from its parameters.
 */
type HarnessSpeaker = {
  remoteAuthor: TeamChatRemoteAuthor;
  /** Scopes the queue's idempotency key to this speaker (`harnessIdempotencyKey`). */
  idempotencyScope: string;
  /**
   * `interrupt` joins the chat's running turn, or starts one; `defer` waits for
   * the running turn to end. A key gets `interrupt` only with the operator's
   * owner switch (`mcp.owner`); a harness session reporting to its starter always does.
   */
  steerMode: "interrupt" | "defer";
  /** The chat participant to keep before delivering, for a speaker with a contact. */
  participant?: () => SessionParticipant;
  /**
   * Set only for a harness's own key: its id, and whether the operator gave it
   * `mcp.model`. A speaker without it never has a `/model` read as a command.
   */
  modelCommand?: { keyId: string; hasScope: boolean };
  /**
   * Set only for a harness session Player One runs: the turn it speaks from,
   * whose origin and scheduled jobs its message carries
   * (`turnProvenanceStamp`). A key's harness has none, so the turn it starts
   * is judged by its door (`resolveEntryOrigin`: `remote`, or the operator's
   * under the owner switch).
   */
  turn?: TurnOrigin;
  /**
   * Set only for a harness session Player One runs: the team-chat chain its
   * report continues, so a starter and its harness answering each other meet
   * the loop limit (`sessions/team-chat-turn-chain.ts`).
   */
  chain?: TeamChatCausalChain;
};

export async function sendHarnessChatMessage(
  params: HarnessChatSendParams,
  deps: HarnessChatSendDeps,
): Promise<HarnessChatSendOutcome> {
  const { caller } = params;
  return await deliverHarnessMessage(
    {
      speaker: {
        remoteAuthor: buildMcpHarnessRemoteAuthor({ keyId: caller.keyId, displayName: caller.displayName }),
        idempotencyScope: caller.keyId,
        steerMode: callerHasScope(caller, "mcp.owner") ? "interrupt" : "defer",
        participant: () => harnessParticipant(caller),
        modelCommand: { keyId: caller.keyId, hasScope: callerHasScope(caller, "mcp.model") },
      },
      sessionKey: params.sessionKey,
      message: params.message,
      idempotencyKey: params.idempotencyKey,
      ...(params.attachments ? { attachments: params.attachments } : {}),
    },
    deps,
  );
}

/**
 * `manager_respond`: a harness session Player One started tells the session
 * that started it something (`mcp-server/harness-session/`).
 *
 * THE SAME DOOR AS A KEY'S HARNESS, WITH THE TARGET FIXED. The chat is the
 * starter the credential was bound to, never a parameter, so a harness session
 * reaches its own starter and nothing else. The message lands as `remote_peer`
 * from `mcp:<harness session key>`, named as that session, so the starter
 * reads it as the harness's words and never the operator's, and a turn it
 * starts is never an owner turn. It reaches the starter at once
 * (`interrupt`): an idle starter starts a turn on it, and a starter in the
 * middle of one takes it into that turn, as a teammate's message to a running
 * session does (operator, 2026-11-14: "the mcp should allow interrupt or
 * turn"). `defer` made it wait behind the starter's own turn, and a starter
 * often is in a turn waiting for exactly this report. The one turn it does not
 * join is the owner's: that run refuses the steer and the report gets a turn
 * of its own (see the header). A harness session has no contact, so no
 * participant is kept; the tag names it from the stored name.
 *
 * IT CARRIES THE HARNESS TURN'S ORIGIN. The report is one session's message to
 * another, so it is stamped with the turn it was sent in
 * (`acp/control-plane/harness-turn-origin.ts`), as the harness's `teammate`
 * sends already are, and the starter's turn it starts is judged as that turn
 * was. A harness the operator's turn started reports as the operator's, so
 * the starter may answer it with `teammate` (Frank, 22 Nov 2026: "that
 * follow-up should be allowed"); one a job or an outside turn drove reports as
 * that, and is refused as before. A report is the runtime's report on the
 * harness's work (`readHarnessReportTurn`, `reportTurnFor`): its current or
 * latest run's origin, never wider than its session's own record, so a
 * harness an outside turn started reports as outside after any turn.
 *
 * AND ITS TURN'S TEAM-CHAT CHAIN, one hop on. With an origin that lets the
 * starter answer, the two can answer each other with nobody there, so the
 * report counts as a hop of their exchange as a `teammate` send does, and the
 * loop limit stops them (`sessions/team-chat-turn-chain.ts`; security review
 * of lane N, finding 1).
 */
export async function sendHarnessSessionReport(
  params: {
    /**
     * Who speaks, from what authenticated the request (`mcp-server/session-actor.ts`): a harness session's own key,
     * never the starter's. The starter is where it goes.
     */
    speaker: { starterSessionKey: string; speakerKey: string };
    /** The harness session's current turn (`McpSessionActor.turn`), never anything the request carries. */
    turn: TurnOrigin;
    /** The chain the report continues: its turn's, one hop on (`manager_respond`). */
    chain: TeamChatCausalChain;
    displayName: string;
    message: string;
    idempotencyKey: string;
  },
  deps: Pick<HarnessChatSendDeps, "log">,
): Promise<HarnessChatSendOutcome> {
  return await deliverHarnessMessage(
    {
      speaker: {
        remoteAuthor: buildHarnessSessionRemoteAuthor({
          sessionKey: params.speaker.speakerKey,
          displayName: params.displayName,
        }),
        idempotencyScope: params.speaker.speakerKey,
        steerMode: "interrupt",
        turn: harnessReportTurn(params.speaker.speakerKey, params.turn),
        chain: params.chain,
      },
      sessionKey: params.speaker.starterSessionKey,
      message: params.message,
      idempotencyKey: params.idempotencyKey,
    },
    { sanitize: sanitizeChatSendMessageInput, isChatBusy: () => false, ...deps },
  );
}

/** A turn with its origin taken away, the rest kept. */
function withoutOrigin(turn: TurnOrigin): TurnOrigin {
  const copy = { ...turn };
  delete copy.origin;
  return copy;
}

/**
 * The turn a harness session's report speaks from, as its starter's turn will read it: the report turn's own origin
 * (`reportTurnFor`), only ever narrowed by the origin the harness session's row explicitly records (`readSessionOrigin`,
 * no default), the origin of the turn that started it: the more outside of the two. An outside row origin wins, so a
 * harness an outside turn started reports as outside whatever its turn says. The row never fills a turn with none: a
 * report turn with no origin stays without one, as do a turn whose records would not read and a row that will not
 * read, so the report is unstamped, which is outside (T-inside-rule, trust point 3; the #208 second look, item 17).
 */
export function harnessReportTurn(
  harnessSessionKey: string,
  turn: TurnOrigin,
  readOrigin: (sessionKey: string) => MessageOrigin | undefined = readSessionOrigin,
): TurnOrigin {
  if (turn.unreadable === true) {
    return withoutOrigin(turn);
  }
  if (turn.origin === undefined) {
    return turn;
  }
  let rowOrigin: MessageOrigin | undefined;
  try {
    rowOrigin = readOrigin(harnessSessionKey);
  } catch {
    return { ...withoutOrigin(turn), unreadable: true };
  }
  return rowOrigin === undefined ? turn : { ...turn, origin: moreOutsideOrigin(turn.origin, rowOrigin) };
}

async function deliverHarnessMessage(
  params: {
    speaker: HarnessSpeaker;
    sessionKey: string;
    message: string;
    idempotencyKey: string;
    attachments?: unknown[];
  },
  deps: HarnessChatSendDeps,
): Promise<HarnessChatSendOutcome> {
  const { speaker } = params;
  const rawKey = params.sessionKey.trim();
  // A chat is named by its own key. Anything else would be resolved through
  // the alias rules, and those end at the default agent's main chat.
  if (!parseAgentSessionKey(rawKey)) {
    return refuse(`chat not found: ${rawKey}`, "not_found");
  }
  const { cfg, entry, canonicalKey: sessionKey } = loadSessionEntry(rawKey);
  if (!entry?.sessionId) {
    return refuse(`chat not found: ${rawKey}`, "not_found");
  }
  const authorityCfg = loadConfig();
  const agentId = resolveSessionAgentId({ sessionKey, config: authorityCfg });
  if (isEngramAgentId(agentId)) {
    return refuse("engram_coordinator_admission_required", "not_allowed");
  }
  // An agent on another instance, or a chat another instance opened here: the
  // queue has no turn to give a harness in either.
  const a2aExecution = resolveA2aExecution(agentId);
  if (a2aExecution.kind !== "local") {
    const reason = a2aExecution.kind === "refused" ? a2aExecution.reason : ("direct_chat_only" as const);
    return refuse(describeA2aExecutionRefusal(reason, agentId), reason);
  }
  if (isA2aHostedChat(sessionKey)) {
    return refuse(describeA2aExecutionRefusal("no_return_channel", agentId), "no_return_channel");
  }
  if (!isAuthorizedSessionAgent({ cfg: authorityCfg, sessionKey: rawKey, entry })) {
    return refuse(`chat.send unknown agent id "${agentId}"`, "not_found");
  }
  if (resolveSendPolicy({ cfg, entry, sessionKey, channel: entry.channel, chatType: entry.chatType }) === "deny") {
    return refuse("send blocked by session policy", "not_allowed");
  }
  if (params.attachments && params.attachments.length > 0) {
    return refuse("a harness sends text only; attachments are not accepted", "invalid_argument");
  }
  const rejection = getInlineUserTurnRejection(params.message);
  if (rejection) {
    return {
      ok: false,
      error: errorShape(ErrorCodes.INVALID_REQUEST, formatAgentInlineUserTurnRejection(rejection), {
        details: { reason: "invalid_argument", ...buildInlineUserTurnRejectionDetails(rejection) },
      }),
    };
  }
  const sanitized = deps.sanitize(params.message);
  if (!sanitized.ok) {
    return refuse(sanitized.error, "invalid_argument");
  }
  const text = sanitized.message.trim();
  if (!text) {
    return refuse("message is empty", "invalid_argument");
  }

  // The one command a harness's message may be. It is answered here and never
  // queued, so no agent turn reads it.
  const command = speaker.modelCommand ? parseHarnessModelCommand(text) : undefined;
  if (command && speaker.modelCommand) {
    const cursorBefore = await readCursor(sessionKey);
    const outcome = await runHarnessModelCommand({
      command,
      hasScope: speaker.modelCommand.hasScope,
      chat: readHarnessModelChat(speaker.modelCommand.keyId, sessionKey),
      deps: createHarnessModelDeps(deps.loadModelCatalog ?? (async () => [])),
    });
    await drawHarnessModelNotice({
      sessionKey,
      outcome,
      idempotencyKey: `harness-model:${harnessIdempotencyKey(speaker.idempotencyScope, params.idempotencyKey)}`,
      chatBusy: deps.isChatBusy(sessionKey),
      ...(deps.log ? { log: deps.log } : {}),
    });
    return { ok: true, payload: { status: "handled", sessionKey, cursor: cursorBefore, notice: outcome.notice } };
  }

  // Who spoke, kept on the chat before the delivery, so the turn this wakes
  // already sees the harness's contact. A display fact: a store that cannot be
  // written costs the tag its handle and never the message.
  if (speaker.participant) {
    try {
      await recordSessionParticipant(sessionKey, speaker.participant());
    } catch (error) {
      deps.log?.warn(`evt=mcp_participant_not_recorded session=${sessionKey} error=${JSON.stringify(String(error))}`);
    }
  }

  const cursor = await readCursor(sessionKey);
  const busy = deps.isChatBusy(sessionKey);
  const delivered = await deliverAttributedPeerSessionInput(
    {
      sessionKey,
      idempotencyKey: harnessIdempotencyKey(speaker.idempotencyScope, params.idempotencyKey),
      input: {
        kind: "user",
        text,
        inputProvenance: {
          kind: "remote_peer",
          sourceChannel: MCP_HARNESS_CHANNEL,
          sourceTool: MCP_HARNESS_SOURCE_TOOL,
          remoteAuthor: speaker.remoteAuthor,
          ...turnProvenanceStamp(speaker.turn),
          ...(speaker.chain ? { chain: speaker.chain } : {}),
        },
      },
      steerMode: speaker.steerMode,
    },
    "mcp",
  );
  if (delivered.status === "dropped") {
    return {
      ok: false,
      error: errorShape(
        ErrorCodes.UNAVAILABLE,
        "an earlier delivery with this id was dropped; send the message again with a new id",
        { details: { reason: "unavailable" } },
      ),
    };
  }
  const status: HarnessChatSendStatus =
    delivered.status === "duplicate" || delivered.status === "processed" ? "duplicate" : busy ? "queued" : "started";
  return { ok: true, payload: { status, sessionKey, cursor } };
}
