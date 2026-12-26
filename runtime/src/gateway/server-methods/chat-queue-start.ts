import { keepStartAuto, type StartAutoAnswer } from "../../agents/agent-harness/auto-before-start.js";
import { type HarnessChatOpening, openHarnessAgentChat } from "../../agents/agent-harness/open-chat.js";
import { noticePassedOverHarness } from "../../agents/agent-harness/passed-over-harness-notice.js";
import { asksForAutoRunOn, parseRequestedRunOn } from "../../agents/agent-harness/session-target-decision.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { ensureAppendableSession } from "../../sessions/chat-attachment-manifest.js";
import { chatHasStarted, takeChatStartPlace } from "../first-message-order.js";
import type { ErrorShape } from "../protocol/index.js";
import type { SessionOverrides } from "../protocol/schema/agent.js";
import { loadSessionEntry } from "../session-utils.js";
import type { ChatSessionOverrides } from "./chat-append/session-overrides.js";
import { type AppliedStartPicks, announceStartPicks, storeStartPicks } from "./start-picks-store.js";
import { picksChangeRow, readStartPicks, requestNamesPicks } from "./start-picks.js";

type QueuedMessageStart = {
  cfg: PlayerOneConfig;
  sessionKey: string;
  messageId: string;
  /** A command is refused with its model; any other message runs without a model the chat refuses. */
  isCommand: boolean;
  /** The operator's own connection queues the message (the `operatorConnection` stamp's test): only it opens a chat. */
  byOperator: boolean;
  /** Origin recorded on a brand-new session row when created for a non-owner caller. */
  newSessionMessageOrigin?: "api";
  /** The message's picks, already authorized. */
  sessionOverrides?: ChatSessionOverrides;
  /** The message's text, as it was typed; none for a recording, whose words are not known yet. */
  prompt?: string;
  /** Whether the picked model may start the chat on Arc (`first-model-refusal.ts`). */
  refuseStartOnArc?: Parameters<typeof openHarnessAgentChat>[0]["refuseStartOnArc"];
  loadGatewayModelCatalog?: () => Promise<ModelCatalogEntry[]>;
};

type QueuedMessageStartResult = {
  /** A refusal, and what the sender's page tells it apart by. */
  refusal?: string;
  details?: Record<string, unknown>;
  /** The picks the queued row carries to the message's own turn; none when the message starts the chat. */
  picks?: ChatSessionOverrides;
};

/**
 * The picks a queued message still brings once its chat's place is settled: where it runs is no longer one of them. Nor
 * is what Auto was asked, which goes on the chat's row: a pick that would undo it stays behind, as it does for a message
 * sent straight to the chat. Fast mode goes too, since its cost on the model that answers was never shown (`startRowOf`).
 */
export function picksForQueuedTurn(
  picks: ChatSessionOverrides | undefined,
  auto: StartAutoAnswer | undefined,
): ChatSessionOverrides | undefined {
  const { runOn: _settled, ...left } = picks ?? {};
  if (auto) {
    delete left.autoModel;
    delete left.model;
    if (left.fastMode === true) {
      delete left.fastMode;
      delete left.fastModeCostShown;
    }
    if (auto.row.thinkingLevel) {
      delete left.thinkingLevel;
    }
  }
  return Object.keys(left).length > 0 ? left : undefined;
}

/**
 * Gives a message about to be queued its chat: a new chat is settled on where it runs, as the `agent` RPC and
 * `chat.send` settle one for a message sent straight to them (`agents/agent-harness/open-chat.ts`), and has its session
 * row when this returns.
 *
 * It is settled as the message is queued: the operator's own connection is at hand, and the chat has no row yet. The
 * queue dispatches only into a chat that has its session, on the runtime's client, so where the chat runs is settled
 * before the row is written. A message already starting the chat goes first (`first-message-order.ts`), and a chat that has
 * started is left as it is, but a message that names another place for it to run is refused, and so is a message without
 * picks when the one it waited for was refused with some: it was written to run with them. Returns the refusal, if any,
 * with no row written.
 *
 * The picks of a message that starts the chat are stored with it here, as the other two doors store them before they
 * answer. They are the chat's from then on: they stay when the message is taken out of the queue, and one changed while
 * it waits is not written over when it runs. A chat that has started may still run on other settings, so there the picks
 * wait on the queued row for the message's own turn.
 */
export async function startChatForQueuedMessage(params: QueuedMessageStart): Promise<QueuedMessageStartResult> {
  const readEntry = () => loadSessionEntry(params.sessionKey).entry;
  const place = takeChatStartPlace(params.sessionKey);
  const namesPicks = requestNamesPicks(params);
  const refuse = (refusal: string, details?: Record<string, unknown>): QueuedMessageStartResult => {
    place.release("picks-lost");
    return { refusal, ...(details ? { details } : {}) };
  };
  let onArc: Extract<HarnessChatOpening, { kind: "none" }> | undefined;
  let auto: StartAutoAnswer | undefined;
  let picksOnRow = false;
  try {
    const { picksLost } = await place.earlierSettled();
    if (picksLost && !namesPicks) {
      return refuse(
        "The message before this one was refused, so what was picked with it isn't set for this chat. Nothing was queued. Pick it again, then send this message again.",
      );
    }
    const { model, thinkingLevel, poolId, poolCoversChildren, runOn, autoModel } = params.sessionOverrides ?? {};
    const runPlace = parseRequestedRunOn(runOn);
    if (!runPlace.ok) {
      return refuse(runPlace.error);
    }
    const startsChat = !chatHasStarted(params.sessionKey, readEntry());
    if (startsChat) {
      // Before a harness starts for them, as the other two doors read theirs: a pool nobody can read refuses the message.
      const read = readStartPicks(params.sessionOverrides as SessionOverrides | undefined, ALREADY_AUTHORIZED);
      if (!read.ok) {
        return refuse(read.error.message, read.error.details as Record<string, unknown> | undefined);
      }
    }
    if (params.byOperator && (runPlace.value || startsChat)) {
      const opening = await openHarnessAgentChat({
        cfg: params.cfg,
        sessionKey: params.sessionKey,
        readEntry,
        byPerson: true,
        ...(model ? { model } : {}),
        ...(thinkingLevel ? { effort: thinkingLevel } : {}),
        ...(poolId ? { poolId } : {}),
        ...(poolCoversChildren !== undefined ? { poolCoversChildren } : {}),
        ...(autoModel ? { startedOnAuto: true } : {}),
        ...(params.prompt ? { prompt: params.prompt } : {}),
        ...(runPlace.value ? { requestedHarness: runPlace.value } : {}),
        askedAuto: asksForAutoRunOn(runOn),
        ...(params.refuseStartOnArc ? { refuseStartOnArc: params.refuseStartOnArc } : {}),
      });
      if (opening.kind === "refused") {
        return namesPicks ? refuse(opening.message, opening.details) : { refusal: opening.message };
      }
      if (opening.kind === "none") {
        onArc = opening;
      }
      auto = "auto" in opening ? opening.auto : undefined;
    }
    const picks = picksForQueuedTurn(params.sessionOverrides, auto);
    const stored = startsChat && picks ? await storePicks(params, picks, auto) : undefined;
    if (stored && !stored.ok) {
      return refuse(stored.error.message, stored.error.details as Record<string, unknown> | undefined);
    }
    picksOnRow = Boolean(stored?.applied);
    if (params.newSessionMessageOrigin) {
      await ensureAppendableSession(params.sessionKey, { newSessionMessageOrigin: params.newSessionMessageOrigin });
    } else {
      await ensureAppendableSession(params.sessionKey);
    }
    if (onArc) {
      const { storePath } = loadSessionEntry(params.sessionKey);
      await keepStartAuto({ storePath, sessionKey: params.sessionKey, answer: onArc.auto });
      await noticePassedOverHarness({ sessionKey: params.sessionKey, note: onArc.passedOverHarnessNote });
    }
    if (stored?.applied) {
      const announced = await announceStartPicks({
        sessionKey: params.sessionKey,
        storePath: stored.storePath,
        agentId: resolveAgentIdFromSessionKey(params.sessionKey),
        messageId: params.messageId,
        applied: stored.applied,
      });
      if (!announced.ok) {
        // The chat has the picks all the same, so they aren't lost for the message behind this one.
        return { refusal: announced.error.message };
      }
    }
    // Only now the place is given up, so a message behind this one is not queued ahead of the line.
    place.release("accepted");
    return !startsChat && picks ? { picks } : {};
  } catch (error) {
    // A message waiting behind this one was written to run with its picks.
    if (namesPicks && !picksOnRow) {
      place.release("picks-lost");
    }
    throw error;
  } finally {
    place.release();
  }
}

/** The picks were held to the sender's rights before they came here (`enqueueComposerQueueMessage`). */
const ALREADY_AUTHORIZED = { runOn: true, model: true, pool: true };

/** Puts the message's picks on the row of the chat it starts. A refusal leaves the row as it was. */
async function storePicks(
  params: QueuedMessageStart,
  overrides: ChatSessionOverrides,
  auto: StartAutoAnswer | undefined,
): Promise<{ ok: true; applied?: AppliedStartPicks; storePath?: string } | { ok: false; error: ErrorShape }> {
  const read = readStartPicks(overrides as SessionOverrides, ALREADY_AUTHORIZED);
  if (!read.ok) {
    return read;
  }
  if (!picksChangeRow(read.picks)) {
    return { ok: true };
  }
  return await storeStartPicks({
    cfg: params.cfg,
    sessionKey: params.sessionKey,
    picks: read.picks,
    ...(params.newSessionMessageOrigin ? { newSessionMessageOrigin: params.newSessionMessageOrigin } : {}),
    ...(auto ? { autoAnswered: true } : {}),
    ...(params.isCommand ? { modelMustApply: true } : {}),
    ...(params.loadGatewayModelCatalog ? { loadGatewayModelCatalog: params.loadGatewayModelCatalog } : {}),
  });
}
