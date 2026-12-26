import { randomUUID } from "node:crypto";
import type { AppendSystemEntryParams } from "../../../gateway/system-entry.js";
import type {
  ExecApprovalLimitReset,
  ExecApprovalTurnOn,
  LimitResetCardOutcome,
  TurnOnCardOutcome,
  TurnOnCardReason,
} from "../../../infra/exec-approvals.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import { createPluginRuntime } from "../../../plugins/runtime/index.js";
import { type TurnOrigin, turnProvenanceStamp } from "../../../sessions/message-origin.js";
import { requestExecApprovalDecision } from "../../bash-tools.exec-approval-request.js";
import { DEFAULT_APPROVAL_TIMEOUT_MS } from "../../bash-tools.exec-runtime.js";
import { resolveExecApprovalLeadChat } from "../../exec-approval-lead.js";
import type { DeliverSessionInputParams, SessionSystemInput } from "../../session-input/types.js";
import { readRunTurnOrigin, readTurnOrigin } from "../../turn-origin.js";
import type { OperatorDeviceTurn } from "./operator-devices.js";
import {
  forgetWaitingTakeOnCard,
  keepWaitingTakeOnCard,
  markTakeOnCardAnswered,
  type TakeOnCardWaitingStore,
} from "./take-on-card-restart.js";

const log = createSubsystemLogger("agents/take-on-card");

/**
 * The operator's own yes for one piece of work taken on from outside that can change things (D-1127-take-on, rule 2;
 * Frank, 27 Nov 2026 12:15, "1 yes / 2 exactly"): a harness send to a harness agent that may change things
 * (`team-chat/runtime.ts`, A-1127-14 (b)) and a changing call on the operator's paired computer or browser
 * (`device-take-over.ts`, A-1127-14 (c)). Built by 7f1f312c for (c) and shared here so both ask the same card.
 *
 * The card is the exec approval card, with Always off (`alwaysAllowPersists: false`) and its command open from the
 * start (`openCommand`): the text is the sentence the operator answers, every outside value in it shown whole and with
 * nothing hidden (`visibleOnCard`). It is raised in the asking chat, or for a helper the operator's lead chat it works
 * for (`exec-approval-lead.ts`). One card waits per session at a time, so no session floods the operator.
 */

export { CARD_QUOTE_MAX_CHARS, CardQuotes, rawOf, visibleOnCard } from "./card-text.js";

/** What the card asks: its sentence, for which turn, by which agent. */
export type TakeOnCardAsk = {
  id: string;
  line: string;
  turn: OperatorDeviceTurn;
  agentId?: string;
  /** What the card draws beside its sentence when it asks to use a provider's limit reset. */
  limitReset?: ExecApprovalLimitReset;
  /** Only the operator may approve directly in Arc, never through an app. */
  operatorOnly?: boolean;
  /** What the card draws in place of its sentence when it asks to turn a provider or account back on. */
  turnOn?: ExecApprovalTurnOn;
};

export type TakeOnCardDeps = {
  /** The operator's answer on the card: true for yes, false for no, null for no answer in time. The exec card by default. */
  askOperator?: (ask: TakeOnCardAsk) => Promise<boolean | null>;
};

/** The sessions with a take-on card waiting for the operator: one at a time each. */
const cardsWaiting = new Set<string>();

/** The refusal a second card from the same session meets while one waits. */
export const TAKE_ON_CARD_BUSY =
  "Refused: a card from this session is already waiting for the operator's answer. Wait for it, then ask again. Nothing was done.";

/** Whether a take-on card from this session is waiting for the operator now. */
export function takeOnCardWaiting(sessionKey: string): boolean {
  return cardsWaiting.has(sessionKey.trim());
}

/** The exec approval card, Always off and open: the decision for this one ask, waited on. */
async function askOnExecApprovalCard(ask: TakeOnCardAsk): Promise<boolean | null> {
  const askSessionKey = resolveExecApprovalLeadChat(ask.turn);
  const decision = await requestExecApprovalDecision({
    id: ask.id,
    command: ask.line,
    cwd: "",
    host: "gateway",
    security: "allowlist",
    ask: "always",
    alwaysAllowPersists: false,
    openCommand: true,
    ...(ask.limitReset ? { limitReset: ask.limitReset } : {}),
    ...(ask.operatorOnly === true ? { operatorOnly: true } : {}),
    ...(ask.turnOn ? { turnOn: ask.turnOn } : {}),
    timeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS,
    ...(ask.agentId ? { agentId: ask.agentId } : {}),
    ...(ask.turn.sessionKey ? { sessionKey: ask.turn.sessionKey } : {}),
    ...(askSessionKey ? { askSessionKey } : {}),
  });
  if (decision === null) {
    return null;
  }
  return decision === "allow-once" || decision === "allow-always";
}

/** The operator's answer to one take-on card. */
export type TakeOnCardAnswer = "yes" | "no" | "expired" | "busy";

/**
 * Raise one take-on card and wait for the operator: "yes", "no" (a no, or a card that could not be raised), "expired"
 * (no answer in time), or "busy" when a card from this session is already waiting. The session's place is taken before the first
 * wait, so a caller that does not await still holds it.
 */
export async function raiseTakeOnApprovalCard(
  ask: { id?: string; line: string; turn: OperatorDeviceTurn; agentId?: string; operatorOnly?: boolean },
  deps: TakeOnCardDeps = {},
): Promise<TakeOnCardAnswer> {
  const sessionKey = ask.turn.sessionKey?.trim();
  if (!sessionKey) {
    return "no";
  }
  if (cardsWaiting.has(sessionKey)) {
    return "busy";
  }
  cardsWaiting.add(sessionKey);
  try {
    const yes = await (deps.askOperator ?? askOnExecApprovalCard)({
      id: ask.id ?? randomUUID(),
      line: ask.line,
      turn: ask.turn,
      ...(ask.agentId ? { agentId: ask.agentId } : {}),
      ...(ask.operatorOnly === true ? { operatorOnly: true } : {}),
    });
    return yes === null ? "expired" : yes ? "yes" : "no";
  } catch {
    return "no";
  } finally {
    cardsWaiting.delete(sessionKey);
  }
}

/** Test-only: forget every waiting card. */
export function clearTakeOnCardsForTest(): void {
  cardsWaiting.clear();
}

/**
 * The take-on card that does not hold the asking turn (T-1207, Frank 7 Dec 2026 15:26, "Yes, don't block"; Mai's
 * simple cut, 21:33): the tool is answered at once with the card's id, the work (`onAnswer`) runs once on the
 * operator's answer, and the asking chat is told, as team chat's take-on tells it. The same card and limits as
 * `raiseTakeOnApprovalCard`: one card waits per chat, for the same window.
 *
 * The note queues a turn of the asking chat with `deliver: false`, so its reply goes to no channel, stamped with the
 * asking turn's origin and scheduled jobs caught at the ask (`systemInputProvenance`): the woken turn keeps the
 * asking turn's limits, never the operator's because the operator answered or wrote in that chat meanwhile. With no
 * asking origin known (nor jobs) the note is only recorded, since an unstamped turn would continue whatever turn came
 * last.
 */

/** What the asking chat is told once the work has run on the answer. */
export type TakeOnCardAnswerNote = {
  event: "completed" | "denied" | "expired" | "failed";
  text: string;
  /** On a card that asked to use a limit reset: what came of it, which `event` alone can't say. */
  limitResetOutcome?: LimitResetCardOutcome;
  /** On a card that asked to turn something back on: what came of it, and why a yes turned nothing on. */
  turnOnOutcome?: TurnOnCardOutcome;
  turnOnReason?: TurnOnCardReason;
};

/** The note as a queued system input: the card's lifecycle entry, stamped with the asking turn's origin and jobs. */
export function takeOnCardNoteInput(params: {
  approvalId: string;
  line: string;
  event: TakeOnCardAnswerNote["event"];
  text: string;
  /** On a card that asked to use a limit reset: its details again, since this entry takes the card's place. */
  limitReset?: ExecApprovalLimitReset;
  limitResetOutcome?: LimitResetCardOutcome;
  /** On a card that asked to turn something back on: the same. */
  turnOn?: ExecApprovalTurnOn;
  turnOnOutcome?: TurnOnCardOutcome;
  turnOnReason?: TurnOnCardReason;
  origin?: TurnOrigin;
}): SessionSystemInput {
  // As every carrier stamps a turn (`turnProvenanceStamp`): a turn the inside rule refused for its marks passes on no
  // inside origin, so the woken turn is never more trusted than the turn that asked (review of 7ff47644e1, P1).
  const stamp = turnProvenanceStamp(params.origin);
  return {
    kind: "system",
    type: "exec-approval",
    text: params.text,
    severity: params.event === "completed" ? "info" : "warn",
    rollupKey: `exec-approval:${params.approvalId}`,
    modelContextLimit: 1,
    data: {
      source: "take-on",
      event: params.event,
      approvalId: params.approvalId,
      command: params.line,
      host: "gateway",
      ...(params.limitReset ? { limitReset: params.limitReset } : {}),
      ...(params.limitResetOutcome ? { limitResetOutcome: params.limitResetOutcome } : {}),
      ...(params.turnOn ? { turnOn: params.turnOn } : {}),
      ...(params.turnOn && params.turnOnOutcome ? { turnOnOutcome: params.turnOnOutcome } : {}),
      ...(params.turnOn && params.turnOnReason ? { turnOnReason: params.turnOnReason } : {}),
    },
    ...stamp,
  };
}

export type TakeOnCardPendingDeps = TakeOnCardDeps & {
  /** Queue the note as a turn of the asking chat. */
  deliverNote?: (params: DeliverSessionInputParams) => Promise<unknown>;
  /** Record the note in the asking chat with no turn. */
  recordNote?: (params: AppendSystemEntryParams) => Promise<unknown>;
  /** Durable store of waiting cards for the restart sweep (`take-on-card-restart.ts`). */
  waiting?: TakeOnCardWaitingStore;
  /** The asking turn's origin, when the turn does not carry it; undefined when it cannot be read. */
  askingOrigin?: (turn: OperatorDeviceTurn) => TurnOrigin | undefined;
  now?: () => number;
};

export type TakeOnCardPendingResult =
  | { ok: true; approvalId: string }
  | { ok: false; error: "no_session" | "busy" | "not_kept"; message: string };

function defaultAskingOrigin(turn: OperatorDeviceTurn): TurnOrigin | undefined {
  try {
    const runId = turn.runId?.trim();
    if (runId) {
      return readRunTurnOrigin(runId);
    }
    const sessionKey = turn.sessionKey?.trim();
    return sessionKey ? readTurnOrigin({ sessionKey }) : undefined;
  } catch {
    return undefined;
  }
}

// Created on first use, never at module scope: the plugin runtime reaches this module through its own imports, and
// creating it while this module is evaluated re-enters it (the pattern and its reason are in `team-chat/runtime.ts`).
// Imported statically: a dynamic import of a module others import statically fails the build.
let cachedSessionInput: ReturnType<typeof createPluginRuntime>["sessionInput"] | null = null;

async function defaultDeliverNote(params: DeliverSessionInputParams): Promise<unknown> {
  cachedSessionInput ??= createPluginRuntime({ allowGatewaySessionInputBinding: true }).sessionInput;
  return await cachedSessionInput.deliver(params);
}

async function defaultRecordNote(params: AppendSystemEntryParams): Promise<unknown> {
  const { appendSystemEntryInSessionLane } = await import("../../session-input/passive-entry.runtime.js");
  return await appendSystemEntryInSessionLane(params);
}

const defaultWaiting: TakeOnCardWaitingStore = {
  keep: (card) => keepWaitingTakeOnCard(card),
  markAnswered: (id) => markTakeOnCardAnswered(id),
  forget: (id) => forgetWaitingTakeOnCard(id),
};

/**
 * Raise one take-on card and return at once. `onAnswer` runs once with "yes", "no" (a no, or a card that could not be
 * raised) or "expired", and says what the asking chat is told.
 */
export async function raiseTakeOnCardPending(
  ask: Omit<TakeOnCardAsk, "id"> & {
    /** The card's sentence as the asking agent may read it, when that differs (`WaitingTakeOnCard.agentLine`). */
    agentLine?: string;
  },
  onAnswer: (answer: "yes" | "no" | "expired") => Promise<TakeOnCardAnswerNote>,
  deps: TakeOnCardPendingDeps = {},
): Promise<TakeOnCardPendingResult> {
  const sessionKey = ask.turn.sessionKey?.trim();
  if (!sessionKey) {
    return {
      ok: false,
      error: "no_session",
      message: "This call has no chat to ask the operator in, so no card was raised. Nothing was changed.",
    };
  }
  if (cardsWaiting.has(sessionKey)) {
    return { ok: false, error: "busy", message: TAKE_ON_CARD_BUSY };
  }
  // The place is taken before anything is awaited, so two asks at once cannot both raise.
  cardsWaiting.add(sessionKey);
  // Caught now: a turn that lands in this chat while the card waits must not decide the woken turn's origin.
  let askingOrigin: TurnOrigin | undefined;
  try {
    askingOrigin = ask.turn.origin ?? (deps.askingOrigin ?? defaultAskingOrigin)(ask.turn);
  } catch {
    askingOrigin = undefined;
  }
  const id = randomUUID();
  const waiting = deps.waiting ?? defaultWaiting;
  const now = deps.now ?? Date.now;
  const stamp = turnProvenanceStamp(askingOrigin);
  try {
    await waiting.keep({
      id,
      sessionKey,
      cardSessionKey: resolveExecApprovalLeadChat(ask.turn) ?? sessionKey,
      line: ask.line,
      ...(ask.agentLine !== undefined ? { agentLine: ask.agentLine } : {}),
      expiresAtMs: now() + DEFAULT_APPROVAL_TIMEOUT_MS,
      ...(ask.limitReset ? { limitReset: ask.limitReset } : {}),
      ...(ask.turnOn ? { turnOn: ask.turnOn } : {}),
      ...stamp,
    });
  } catch (error) {
    cardsWaiting.delete(sessionKey);
    log.warn(
      `evt=take-on-card-not-kept session=${sessionKey} error=${error instanceof Error ? error.name : "unknown"}`,
    );
    return {
      ok: false,
      error: "not_kept",
      message: "The card could not be saved, so a restart would lose it; nothing was asked. Try again shortly.",
    };
  }
  let answered: Promise<boolean | null>;
  try {
    answered = (deps.askOperator ?? askOnExecApprovalCard)({
      id,
      line: ask.line,
      turn: ask.turn,
      ...(ask.agentId ? { agentId: ask.agentId } : {}),
      ...(ask.limitReset ? { limitReset: ask.limitReset } : {}),
      ...(ask.operatorOnly === true ? { operatorOnly: true } : {}),
      ...(ask.turnOn ? { turnOn: ask.turnOn } : {}),
    });
  } catch (error) {
    answered = Promise.reject(error);
  }
  void answered
    .then(
      (yes): "yes" | "no" | "expired" => (yes === null ? "expired" : yes ? "yes" : "no"),
      () => "no" as const,
    )
    .then((answer) => {
      // Answered: the chat may ask again while the work runs.
      cardsWaiting.delete(sessionKey);
      return tellTakeOnCardAnswer({
        id,
        sessionKey,
        line: ask.line,
        ...(ask.limitReset ? { limitReset: ask.limitReset } : {}),
        ...(ask.turnOn ? { turnOn: ask.turnOn } : {}),
        answer,
        askingOrigin,
        onAnswer,
        deps,
        waiting,
      });
    });
  return { ok: true, approvalId: id };
}

async function tellTakeOnCardAnswer(params: {
  id: string;
  sessionKey: string;
  line: string;
  limitReset?: ExecApprovalLimitReset;
  turnOn?: ExecApprovalTurnOn;
  answer: "yes" | "no" | "expired";
  askingOrigin: TurnOrigin | undefined;
  onAnswer: (answer: "yes" | "no" | "expired") => Promise<TakeOnCardAnswerNote>;
  deps: TakeOnCardPendingDeps;
  waiting: TakeOnCardWaitingStore;
}): Promise<void> {
  const { id, sessionKey, deps, waiting } = params;
  try {
    let note: TakeOnCardAnswerNote;
    let markFailed = false;
    if (params.answer === "yes") {
      // Persist the answered marker before running the approved work so a crash mid-apply cannot claim nothing changed.
      try {
        await waiting.markAnswered(id);
      } catch (error) {
        markFailed = true;
        log.warn(
          `evt=take-on-card-mark-answered-failed session=${sessionKey} error=${error instanceof Error ? error.name : "unknown"}`,
        );
      }
    }
    if (markFailed) {
      note = {
        event: "failed",
        text: "The operator said yes on the card, but the card state could not be saved before applying, so nothing was changed. Try again shortly.",
        // Whether it is on by now isn't known here.
        turnOnOutcome: "unknown",
      };
    } else {
      try {
        note = await params.onAnswer(params.answer);
      } catch (error) {
        log.warn(
          `evt=take-on-card-work-failed session=${sessionKey} error=${error instanceof Error ? error.name : "unknown"}`,
        );
        note = {
          event: params.answer === "yes" ? "failed" : "denied",
          text:
            params.answer === "yes"
              ? "The operator said yes on the card, but what it asked for failed while being done. Check before you ask again."
              : "The card was answered, and nothing was changed.",
          // What broke off may have turned it on, or was about to read whether it is.
          turnOnOutcome: params.answer === "expired" ? "expired" : "unknown",
        };
      }
    }
    const idempotencyKey = `take-on-card:${id}`;
    const input = takeOnCardNoteInput({
      approvalId: id,
      line: params.line,
      event: note.event,
      text: note.text,
      ...(params.limitReset ? { limitReset: params.limitReset } : {}),
      ...(note.limitResetOutcome ? { limitResetOutcome: note.limitResetOutcome } : {}),
      ...(params.turnOn ? { turnOn: params.turnOn } : {}),
      ...(note.turnOnOutcome ? { turnOnOutcome: note.turnOnOutcome } : {}),
      ...(note.turnOnReason ? { turnOnReason: note.turnOnReason } : {}),
      ...(params.askingOrigin ? { origin: params.askingOrigin } : {}),
    });
    // An input with no stamp continues whatever turn the chat had last (`systemInputProvenance`): record it instead.
    if (!input.origin && !input.scheduledJobs?.length) {
      await (deps.recordNote ?? defaultRecordNote)({
        sessionKey,
        type: "exec-approval",
        text: input.text,
        ...(input.severity ? { severity: input.severity } : {}),
        rollupKey: `exec-approval:${id}`,
        modelContextLimit: 1,
        ...(input.data ? { data: input.data } : {}),
        idempotencyKey,
      });
      return;
    }
    await (deps.deliverNote ?? defaultDeliverNote)({
      sessionKey,
      idempotencyKey,
      steerMode: "defer",
      input,
      delivery: { deliver: false },
    });
  } catch (error) {
    log.warn(
      `evt=take-on-card-tell-failed session=${sessionKey} error=${error instanceof Error ? error.name : "unknown"}`,
    );
  } finally {
    await waiting.forget(id).catch((error) => {
      log.warn(
        `evt=take-on-card-forget-failed session=${sessionKey} error=${error instanceof Error ? error.name : "unknown"}`,
      );
    });
  }
}
