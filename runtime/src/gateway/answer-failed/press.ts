/**
 * `chat.answerFailed`: the owner presses a button on the card that says no account could answer. "use" and "paid"
 * switch the chat to the card's model and account and answer the waiting message there; "again" asks the same model and
 * account once more and leaves the chat's choice alone.
 *
 * The request names a chat, the card's entry and a button. The model and the account come from the stored card. One
 * card is pressed once: the press is written on it before the message runs, and every later call gets that press back.
 * Only a press that is known to have sent nothing gives the card free again (`CardPress.notSent`).
 */

import { randomUUID } from "node:crypto";
import { isA2aHostedChat } from "../../a2a/conversation/admission.js";
import { resolveA2aExecution } from "../../a2a/dispatch/remote-execution.js";
import { resolveAgentDir } from "../../agents/agent-scope.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { resolveSessionLane } from "../../agents/pi-embedded-runner/lanes.js";
import { sessionSandboxedOrUnknown } from "../../agents/sandbox/runtime-status.js";
import { isAuthorizedSessionAgent } from "../../agents/session-agent-authority.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { isEngramAgentId } from "../../engram/runtime-policy.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { enqueueCommandInLane, isGatewayDraining } from "../../process/command-queue.js";
import { isAcpSessionKey, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { resolveSendPolicy } from "../../sessions/send-policy.js";
import { readTranscriptEntries } from "../../ui-cards/transcript-entries.js";
import { clearAcceptPending, markAcceptPending } from "../accept-pending.js";
import { damagedChatOf } from "../damaged-chat-refusal.js";
import { ADMIN_SCOPE } from "../method-scopes.js";
import { isOperatorChatConnection } from "../operator-chat-connection.js";
import { applyOperatorSessionPatch } from "../operator-session-patch.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "../protocol/client-info.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { isSessionWorkInFlight } from "../server-methods/chat.js";
import type { GatewayClient, GatewayRequestContext, GatewayRequestHandlers } from "../server-methods/types.js";
import { resolveExistingSessionTranscriptPath } from "../session-utils.fs.js";
import { loadSessionEntry } from "../session-utils.js";
import { type AccountCheck, checkAccountAtPress, stepModelRef } from "./account-check.js";
import { recordCardPress } from "./press-record.js";
import { runWaitingMessage } from "./run-waiting-message.js";
import {
  type AnswerChoice,
  type CardPress,
  type CardStep,
  chatWentOnAfter,
  isAnswerChoice,
  readStoredCard,
  waitingMessageOf,
} from "./stored-card.js";

const log = createSubsystemLogger("gateway/answer-failed");

export type PressRefusalReason =
  | Extract<AccountCheck, { ok: false }>["reason"]
  | "not_allowed"
  | "chat_not_supported"
  | "card_not_found"
  | "step_not_offered"
  | "chat_went_on"
  | "may_have_acted"
  | "not_own_message"
  | "busy"
  | "restarting"
  | "switch_refused"
  | "not_recorded";

type PressRefusal = { ok: false; reason: PressRefusalReason; message: string };
type PressAnswer = {
  ok: true;
  /** `accepted`: the message is being answered. `switched`: only the chat was switched. */
  status: "accepted" | "switched";
  pressed: CardPress;
};
export type PressResult = PressAnswer | PressRefusal;

type PressRequest = {
  sessionKey: string;
  entryId: string;
  choice: AnswerChoice;
  client: GatewayClient | null;
  context: GatewayRequestContext;
};

function refuse(reason: PressRefusalReason, message: string): PressRefusal {
  return { ok: false, reason, message };
}

function answerOf(pressed: CardPress): PressAnswer {
  return { ok: true, status: pressed.runId ? "accepted" : "switched", pressed };
}

const BUSY = refuse("busy", "This chat is already working on a message. Nothing was sent. Wait for it to finish.");
const RESTARTING = refuse("restarting", "Arc is restarting. Nothing was sent. Try again in a moment.");
const WENT_ON = refuse("chat_went_on", "This chat has gone on since then. Nothing was sent. Write a new message.");

/** The result of an earlier press, or undefined when the card can be pressed: never yet, or with nothing sent. */
function earlierResult(pressed: CardPress | undefined): PressResult | undefined {
  if (!pressed || pressed.notSent === "open") {
    return undefined;
  }
  return pressed.notSent === "closed" ? WENT_ON : answerOf(pressed);
}

type PressChat = {
  loaded: ReturnType<typeof loadSessionEntry>;
  entry: SessionEntry;
  sessionKey: string;
  agentId: string;
  transcriptPath: string;
};

/** The chat as it is now, or why its card can't be pressed. */
function openChat(requestedKey: string): PressChat | PressRefusal {
  const loaded = loadSessionEntry(requestedKey);
  const { cfg, entry, storePath, canonicalKey: sessionKey } = loaded;
  const agentId = resolveAgentIdFromSessionKey(sessionKey);
  const transcriptPath = entry?.sessionId
    ? resolveExistingSessionTranscriptPath(entry.sessionId, storePath, entry.sessionFile, agentId)
    : undefined;
  if (
    !entry ||
    !transcriptPath ||
    damagedChatOf(loaded) ||
    isEngramAgentId(agentId) ||
    !isAuthorizedSessionAgent({ cfg, sessionKey, entry })
  ) {
    return refuse("card_not_found", "Arc can't find this message in the chat. Nothing was sent.");
  }
  if (
    isAcpSessionKey(sessionKey) ||
    entry.acp !== undefined ||
    (entry.sessionTarget !== undefined && entry.sessionTarget.kind !== "native") ||
    isA2aHostedChat(sessionKey) ||
    resolveA2aExecution(agentId).kind !== "local" ||
    sessionSandboxedOrUnknown({ cfg, sessionKey, sessionId: entry.sessionId }) ||
    resolveSendPolicy({ cfg, entry, sessionKey, channel: entry.channel, chatType: entry.chatType }) === "deny"
  ) {
    return refuse("chat_not_supported", "This button doesn't work in this chat. Nothing was sent.");
  }
  return { loaded, entry, sessionKey, agentId, transcriptPath };
}

/** Puts the chat on the step's model and account, and answers why not when its row doesn't hold both afterwards. */
async function switchChat(
  chat: PressChat,
  step: CardStep,
  context: GatewayRequestContext,
): Promise<PressRefusal | undefined> {
  const entryHoldsBoth = (entry: SessionEntry, modelRefused: unknown): boolean =>
    !modelRefused &&
    entry.providerOverride === step.provider &&
    entry.modelOverride === step.model &&
    entry.authProfileOverride === step.profileId &&
    entry.authProfileOverrideSource === "user";

  const patched = await applyOperatorSessionPatch({
    key: chat.sessionKey,
    patch: { model: stepModelRef(step) },
    cfg: chat.loaded.cfg,
    loadGatewayModelCatalog: context.loadGatewayModelCatalog,
    acceptEntry: ({ entry, modelRefused }) =>
      entryHoldsBoth(entry, modelRefused)
        ? undefined
        : errorShape(ErrorCodes.INVALID_REQUEST, "row_differs", {
            details: { kind: modelRefused?.kind ?? "row_differs" },
          }),
  });
  const holdsBoth = patched.ok && entryHoldsBoth(patched.entry, patched.modelRefused);
  if (holdsBoth) {
    return undefined;
  }
  // The patch words its refusals for the picker and for agents, with ids in them: the person reads plain ones here.
  const detailKind = !patched.ok ? (patched.error.details as { kind?: unknown } | undefined)?.kind : undefined;
  const kind = patched.ok
    ? (patched.modelRefused?.kind ?? "row_differs")
    : typeof detailKind === "string"
      ? detailKind
      : patched.error.code;
  log.warn(`evt=press_switch_refused kind=${kind} provider=${step.provider} model=${step.model}`);
  return refuse(
    "switch_refused",
    kind === "MODEL_TOO_SMALL"
      ? `This conversation is too long for ${step.name}. Nothing was sent. Choose another model.`
      : `This chat can't use ${step.name} on ${step.account} right now. Nothing was sent. Choose another model.`,
  );
}

/** Everything about one press, in the chat's lane: nothing else is written to the chat meanwhile. */
async function pressInLane(request: PressRequest): Promise<{ result: PressResult; run?: () => void }> {
  const { entryId, choice, context, client } = request;
  const chat = openChat(request.sessionKey);
  if ("ok" in chat) {
    return { result: chat };
  }
  const entries = (await readTranscriptEntries(chat.transcriptPath)) ?? [];
  const card = readStoredCard(entries.find((entry) => entry.id === entryId));
  if (!card) {
    return { result: refuse("card_not_found", "Arc can't find this message in the chat. Nothing was sent.") };
  }
  const earlier = earlierResult(card.pressed);
  if (earlier) {
    return { result: earlier };
  }
  if (isGatewayDraining()) {
    return { result: RESTARTING };
  }
  if (await isSessionWorkInFlight(chat.sessionKey, context)) {
    return { result: BUSY };
  }
  const step = card.steps[choice];
  if (!step) {
    return { result: refuse("step_not_offered", "This card doesn't offer that step. Nothing was sent.") };
  }
  const waiting = waitingMessageOf(entries, entryId);
  if (card.mayHaveActed || waiting.kind === "acted") {
    return {
      result: refuse(
        "may_have_acted",
        "The first try may have done something already. Nothing was sent. Check what's done before you try again.",
      ),
    };
  }
  if (chatWentOnAfter(entries, entryId) || waiting.kind === "none") {
    return { result: WENT_ON };
  }
  const own = card.ownMessage && waiting.fromOwner;
  if (!own && choice !== "use") {
    return { result: refuse("not_own_message", "Somebody else wrote this message. Nothing was sent.") };
  }
  const now = Date.now();
  const checked = checkAccountAtPress({
    cfg: chat.loaded.cfg,
    store: ensureAuthProfileStore(resolveAgentDir(chat.loaded.cfg, chat.agentId), { allowKeychainPrompt: false }),
    entry: chat.entry,
    sessionKey: chat.sessionKey,
    agentId: chat.agentId,
    choice,
    step,
    // The next messages of this chat are somebody else's or scheduled: the account has to be on for those.
    forOthers: !own,
    now,
  });
  if (!checked.ok) {
    return { result: checked };
  }

  const runId = own ? randomUUID() : undefined;
  if (runId) {
    // From here the chat reads as working, so a queued message waits for this one.
    markAcceptPending({ sessionKey: chat.sessionKey, runId });
  }
  const giveUp = (result: PressRefusal) => {
    if (runId) {
      clearAcceptPending({ sessionKey: chat.sessionKey, runId });
    }
    return { result };
  };
  try {
    if (choice !== "again") {
      const refused = await switchChat(chat, step, context);
      if (refused) {
        return giveUp(refused);
      }
    }
    const press: CardPress = {
      choice,
      name: step.name,
      account: step.account,
      at: now,
      ...(runId ? { runId } : {}),
    };
    const { transcriptPath, sessionKey } = chat;
    if (!(await recordCardPress({ transcriptPath, sessionKey, entryId, press }))) {
      return giveUp(notRecorded(choice));
    }
    if (!runId) {
      return { result: answerOf(press) };
    }
    const run = () =>
      runWaitingMessage({
        chat: { sessionKey, agentId: chat.agentId, sessionId: chat.entry.sessionId, cfg: chat.loaded.cfg },
        transcriptPath,
        entryId,
        choice,
        step,
        text: waiting.text,
        runId,
        client,
        context,
      });
    return { result: answerOf(press), run };
  } catch (error) {
    log.warn(`evt=press_failed choice=${choice} error=${error instanceof Error ? error.name : typeof error}`);
    return giveUp(notRecorded(choice));
  }
}

function notRecorded(choice: AnswerChoice): PressRefusal {
  return refuse(
    "not_recorded",
    choice === "again"
      ? "Arc couldn't save this press. Nothing was sent. Try again."
      : "Arc couldn't save this press. Nothing was sent, but this chat may already use the new model. Try again.",
  );
}

/** Presses under way, so a second call for a card waits for the first and gets its result. */
const underWay = new Map<string, Promise<PressResult>>();

async function press(request: PressRequest): Promise<PressResult> {
  const chat = openChat(request.sessionKey);
  if ("ok" in chat) {
    return chat;
  }
  // The press first: after it, the chat is at work on this very message.
  const entries = (await readTranscriptEntries(chat.transcriptPath)) ?? [];
  const earlier = earlierResult(readStoredCard(entries.find((entry) => entry.id === request.entryId))?.pressed);
  if (earlier) {
    return earlier;
  }
  if (isGatewayDraining()) {
    return RESTARTING;
  }
  if (await isSessionWorkInFlight(chat.sessionKey, request.context)) {
    return BUSY;
  }
  const { result, run } = await enqueueCommandInLane(resolveSessionLane(chat.sessionKey), () => pressInLane(request));
  run?.();
  return result;
}

/**
 * The owner's own paired chat page connection: requires a paired device, admin scope, and a chat UI client, allowing
 * platform-token-signed-in owner sessions while refusing apps, API keys, software callers, local capabilities, CLI
 * host operators, and runtime backend clients.
 */
function isPairedOwnerChatPageCaller(client: GatewayClient | null): boolean {
  if (!client?.connect) {
    return false;
  }
  const deviceId = client.connect.device?.id?.trim();
  if (!deviceId) {
    return false;
  }
  const internal = client.internal;
  if (
    internal !== undefined &&
    Object.entries(internal).some(([key, value]) => key !== "platformToken" && value !== undefined)
  ) {
    return false;
  }
  const info = client.connect.client;
  if (info?.id === GATEWAY_CLIENT_IDS.GATEWAY_CLIENT || info?.mode === GATEWAY_CLIENT_MODES.BACKEND) {
    return false;
  }
  const scopes = Array.isArray(client.connect.scopes) ? client.connect.scopes : [];
  return scopes.includes(ADMIN_SCOPE) && isOperatorChatConnection(client);
}

/** The one entry of a press: who may press, then one press per card. */
export async function pressFailedAnswerCard(request: PressRequest): Promise<PressResult> {
  if (!isPairedOwnerChatPageCaller(request.client)) {
    return refuse("not_allowed", "Only the owner can press this, in their own chat page. Nothing was sent.");
  }
  const key = `${loadSessionEntry(request.sessionKey).canonicalKey}\0${request.entryId}`;
  const first = underWay.get(key);
  if (first) {
    return await first;
  }
  const pressing = press(request).finally(() => underWay.delete(key));
  underWay.set(key, pressing);
  return await pressing;
}

function textParam(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export const answerFailedHandlers: GatewayRequestHandlers = {
  "chat.answerFailed": async ({ params, respond, client, context }) => {
    const sessionKey = textParam(params.sessionKey);
    const entryId = textParam(params.entryId);
    const { choice } = params;
    const extra = Object.keys(params).some((key) => !["sessionKey", "entryId", "choice"].includes(key));
    if (!sessionKey || !entryId || !isAnswerChoice(choice) || extra) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "chat.answerFailed takes sessionKey, entryId and choice."),
      );
      return;
    }
    try {
      const result = await pressFailedAnswerCard({ sessionKey, entryId, choice, client, context });
      if (result.ok) {
        const { status, pressed } = result;
        respond(true, { status, pressed, ...(pressed.runId ? { runId: pressed.runId } : {}) });
        return;
      }
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, result.message, { details: { reason: result.reason } }),
      );
    } catch (error) {
      log.warn(`evt=press_failed choice=${choice} error=${error instanceof Error ? error.name : typeof error}`);
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, "Arc couldn't confirm this press. Try again."));
    }
  },
};
