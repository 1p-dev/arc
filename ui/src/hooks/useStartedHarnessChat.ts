import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAuiState } from "@assistant-ui/store";
import { useChatModelOptional } from "@/contexts/ChatModelContext";
import { newestHarnessAnswer, sameModelRef, type AnswerMessage } from "@/lib/harness-chat-answer";
import type { HarnessChatModels } from "@/lib/harness-chat-models";

/** The chat as it was before its first message went out. */
interface Draft {
  sessionKey: string | null;
  models: HarnessChatModels | null;
  runOn: string | null;
  pick: string | null;
}

/** What this page has seen of the chat's turns and of its stored pick. */
interface Seen {
  sessionKey: string | null;
  running: boolean;
  /** A turn has run while the page was open. */
  ran: boolean;
  /** The stored pick as last seen. */
  pick: string | null;
  /** The pick that was made while the page was open, by the person or by the agent's own switch. */
  madeHere: string | null;
  /** The pick the latest turn went out with, and the newest answer then. */
  turnPick: string | null;
  turnAnswer: string | null;
  /** The pick another model has answered in place of. */
  passedPick: string | null;
}

function nothingSeen(sessionKey: string | null, pick: string | null): Seen {
  return {
    sessionKey,
    running: false,
    ran: false,
    pick,
    madeHere: null,
    turnPick: null,
    turnAnswer: null,
    passedPick: null,
  };
}

/** What the open page knows of the chat's stored pick that its record doesn't say. */
function usePickSeenHere(params: {
  sessionKey: string | null;
  isNew: boolean;
  running: boolean;
  pick: string | null;
  answerKey: string | null;
  answered: string | null;
}): {
  /** Another model has answered a turn that went out with the pick. */
  passed: boolean;
  /** The pick was made while the page was open, so the next turn is the first to go out with it, or was. */
  madeHere: boolean;
  onPick: (ref: string | null) => void;
} {
  const { sessionKey, isNew, running, pick, answerKey, answered } = params;
  const [stored, setSeen] = useState<Seen>(() => nothingSeen(sessionKey, pick));
  const seen = stored.sessionKey === sessionKey ? stored : nothingSeen(sessionKey, pick);
  // On opening, a chat's pick arrives after the page: from none, with no turn seen yet. Any other change was made here.
  const changed = seen.pick !== pick;
  const madeHere = !changed || seen.pick !== null || seen.ran || seen.madeHere === pick;
  const madeHerePick = changed ? (madeHere ? pick : null) : seen.madeHere;
  // A turn that was already running when the pick was made says nothing about the pick, and neither does an answer that
  // only arrived with the chat's history.
  const passed =
    pick !== null &&
    answered !== null &&
    !sameModelRef(answered, pick) &&
    (seen.passedPick === pick ||
      (!running && seen.turnPick === pick && seen.turnAnswer !== null && answerKey !== seen.turnAnswer));
  if (stored !== seen || changed || seen.running !== running || (passed && seen.passedPick !== pick)) {
    const starts = running && !seen.running;
    setSeen({
      sessionKey,
      running,
      ran: seen.ran || running,
      pick,
      madeHere: madeHerePick,
      turnPick: starts ? pick : seen.turnPick,
      // A new chat has no history still to come, so no messages there means no answer yet.
      turnAnswer: starts ? (answerKey ?? (isNew ? "" : null)) : seen.turnAnswer,
      passedPick: passed ? pick : null,
    });
  }
  // Choosing the passed model again is a new pick, though the chat's stored one stays the same.
  const onPick = useCallback((ref: string | null) => {
    setSeen((current) => ({ ...current, madeHere: ref, turnPick: null, turnAnswer: null, passedPick: null }));
  }, []);
  return { passed, madeHere: pick !== null && madeHerePick === pick, onPick };
}

/** The list's own ref for a model that answered under another provider name, so the picker doesn't show it twice. */
function listedAs(refs: readonly string[], answered: string): string {
  if (refs.includes(answered)) return answered;
  return refs.find((ref) => sameModelRef(ref, answered)) ?? answered;
}

/**
 * What the message box says about a harness chat once it has started: the harness it runs on and the model that
 * answers. A new chat's own state is left as it is.
 *
 * - The model is the person's pick while the harness lists it, since the box also chooses the next message's model.
 *   Once another model has answered a turn that went out with that pick, it is the one that answered.
 * - An agent's own switch counts the same while the page is open. One already stored when the page opened doesn't: it
 *   may have been answered by another model since.
 * - Until the list is read after the start, only a pick that was already in the draft stands. Any other, such as one a
 *   rule stored, waits for the list.
 * - With no such pick it is the model that answered last (`newestHarnessAnswer`).
 * - Before the first answer, a chat on its agent's usual harness reads as it did before it started. A chat moved to
 *   another harness names no model: the agent's default belongs to the harness it left.
 * - An ordinary agent has no usual harness, so its chat on one counts as moved. Until its list is read it offers no
 *   models and says no more than the above.
 *
 * The list is read again when a turn starts and when it ends, since a chat's first turn is what settles its harness.
 */
export function useStartedHarnessChat(params: {
  /** The chat runs on a harness; everything here is idle otherwise. */
  enabled: boolean;
  /** The chat's first message has not been accepted yet (`useChatComposer`). An opened chat is never a draft. */
  isDraft: boolean;
  sessionKey: string | null;
  models: HarnessChatModels | null;
  refresh: () => void;
  /** The harness in the agent's settings, when the roster names one. */
  usualHarness: string | null;
  /** The harness of a chat whose key doesn't say it is on one: an ordinary agent's. */
  ordinaryChatHarness?: string | null;
}): {
  models: HarnessChatModels | null;
  /** The harness the chat runs on, when that isn't its agent's usual one. */
  movedTo: string | null;
} {
  const { enabled, isDraft, sessionKey, models, refresh, usualHarness, ordinaryChatHarness = null } = params;
  const ctx = useChatModelOptional();
  const running = useAuiState((s) => enabled && s.thread.isRunning);
  // One string, so the composer renders again only when the answer changes: null until the thread has messages, empty
  // while no reply in it names a model.
  const answerKey = useAuiState((s) => {
    const messages = enabled ? (s.thread.messages as unknown as readonly AnswerMessage[]) : [];
    if (messages.length === 0) return null;
    const answer = newestHarnessAnswer(messages);
    return answer ? `${answer.id}\n${answer.ref}` : "";
  });
  const answered = answerKey ? answerKey.slice(answerKey.indexOf("\n") + 1) : null;

  // `isChatStarted` alone also reads false on the first render of an opened chat.
  const isNew = isDraft && ctx?.isChatStarted?.() === false;
  const runOn = ctx?.runOn ?? null;
  const pick = ctx?.activeModel ?? null;

  // Null for a chat that was already running when the page opened: nothing of it was read before its start.
  const [draft, setDraft] = useState<Draft | null>(null);
  if (
    isNew &&
    (draft?.sessionKey !== sessionKey || draft.models !== models || draft.runOn !== runOn || draft.pick !== pick)
  ) {
    setDraft({ sessionKey, models, runOn, pick });
  }

  const { passed, madeHere, onPick } = usePickSeenHere({ sessionKey, isNew, running, pick, answerKey, answered });

  const pendingApply = ctx?.pendingApply === true;
  const inTurn = running && !isNew;
  const readInTurn = useRef(false);
  useEffect(() => {
    // A change waiting for the turn to end is not in the runtime's answer yet: read once it is.
    if (!enabled || pendingApply || readInTurn.current === inTurn) return;
    readInTurn.current = inTurn;
    refresh();
  }, [enabled, inTurn, pendingApply, refresh]);

  // Until the list is read again after the start, it is the one of the harness the chat was drafted on.
  const readBeforeStart = draft?.sessionKey === sessionKey && draft.models === models;
  const harness = ordinaryChatHarness ?? (readBeforeStart ? draft.runOn : null) ?? models?.harness ?? null;
  const placed = ordinaryChatHarness !== null || (models !== null && usualHarness !== null);
  const movedTo = enabled && !isNew && placed && harness !== usualHarness ? harness : null;
  // The stored record describes the stored pick; any other is one made in this page.
  const record = ctx?.sessionChosenBy;
  const pickedByPerson = pick !== null && (record?.pin !== pick || record.chosenBy.by === "you");
  const pickInDraft = readBeforeStart && draft.pick === pick;
  const pickStands =
    (pickedByPerson || madeHere) && !passed && (pickInDraft || models?.models.includes(pick ?? "") === true);
  // A pick that is itself the model that answered is shown as what it is: the next message asks for it too.
  const pickAnswered = answered !== null && listedAs(models?.models ?? [], answered) === pick;
  const pickSetAside = pick !== null && !pickStands && !pickAnswered && (answered !== null || movedTo !== null);

  const shown = useMemo<HarnessChatModels | null>(() => {
    if (!enabled || isNew || (!answered && !movedTo) || (!models && !movedTo)) return models;
    const read: HarnessChatModels = models ?? { agentId: "", harness: movedTo ?? "", models: [], source: "none" };
    const { running: _running, agentDefault: _agentDefault, ...rest } = read;
    return {
      ...rest,
      // The list still held is the one of the harness the chat left, so none of it can be offered here.
      ...(movedTo && movedTo !== read.harness ? { harness: movedTo, models: [], efforts: undefined } : {}),
      ...(answered ? { running: listedAs(read.models, answered) } : {}),
      ...(pickSetAside ? { pickSetAside: true as const } : {}),
      onPick,
      readAs: read,
    };
  }, [answered, enabled, isNew, models, movedTo, onPick, pickSetAside]);

  return { models: shown, movedTo };
}
