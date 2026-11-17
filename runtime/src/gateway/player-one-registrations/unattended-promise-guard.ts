// The guard on claims that work carries on after the turn ends.
//
// The rule: a reply may say the work continues once the turn is over only when
// that turn has produced a mechanism that can actually run it -- an accepted
// `job_create`, an accepted `teammate` start/send, or a `timer` set, which
// calls this chat back. Nothing else counts. The timer counts because it
// brings the session back: on the dev host (2026-11-17) a main chat set a
// three-minute timer, said it would look again, and had that sentence replaced
// with "I have not started a background task or worker"; the timer then woke
// it and it delivered the report. A false correction is the runtime's own
// untrue statement (Frank, 2026-11-17).
//
// A backgrounded or detached `exec` is explicitly not one of them: the process
// outlives the turn, but nothing wakes the agent when it exits, so the stages
// behind it never start (issue #742, three turns on v0.3.238). The one-shot
// interactive completion callback an interactive `exec` may register is
// process-local and dies with a restart, so it does not make a promise about
// tomorrow true either.
//
// What counts as such a claim is deliberately narrow, because a reply about
// the turn's own work is honest and must be left alone: "the batch is running
// now and will finish in a few minutes" is a fact about a live process, not a
// promise. The guard fires on a claim that reaches past the turn -- an
// explicit unattended cue ("in the background", "while you are away"), a
// horizon beyond it ("over today and tomorrow", "tonight", "over the next few
// hours"), or a claim that the work chains itself with no one driving it. A
// continuation the user is asked to trigger is not one of those.
//
// A sentence that only says a start happened ("the manager I started ran one
// worker") reaches no further than the start it names, so it is a report, not
// a promise, and a report can be about an earlier turn. It is checked against
// what the session has started in any turn: a session the runtime holds below
// this one. A main chat reporting a finished worker's result was corrected
// with "I have not started a background task or worker" on the dev host
// (2026-11-11), a turn after its accepted start, with that worker's session
// on record below it. A start claim that also reaches past the turn ("I've
// launched a background worker, so you can walk away now") is a promise like
// any other and needs this turn's mechanism.
//
// A reply that hands the turn back is left alone: one that ends by asking the
// operator something, or one from a session that has recorded in this turn
// that it is waiting (a `journal` write with status `waiting`). Either way the
// session waits on someone's answer, and nothing is left unattended for the
// correction to warn about. Test arc 7 on the dev host (2026-11-11) read the
// correction in front of a main chat's staffing question, written after its
// `waiting` entry. What this gives up: a false promise in such a reply, and
// in a session waiting on a worker rather than the operator, stands as
// written. The check of state that replaces the sentence patterns decides
// those (private-repo, `promise-guard-state-based-replacement`).
//
// Out of scope: a turn that simply stops with stages left and says nothing
// about them. There is no false statement to correct, so that silent stop
// belongs to the turn-completion work, not here.

import { TEAMMATE_SEND_TOOL_NAME } from "../../agents/tools/policy/teammate-tools.js";
import type { JournalStatus } from "../../journal/fields.js";
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import { isTeamChatOutgoingMirror } from "../../sessions/team-chat.js";
import { endsByAsking, messageText } from "./unattended-promise-hand-back.js";

type MessageContentPart = {
  type?: string;
  text?: string;
  [key: string]: unknown;
};

type TranscriptMessage = {
  role?: string;
  content?: string | MessageContentPart[];
  provenance?: { kind?: string };
  [key: string]: unknown;
};

type BackgroundEvidence = {
  acceptedAt: number;
  /** A start or a send the runtime accepted, or a `wake`: a timer that calls this chat back. */
  action: "start" | "send" | "wake";
};

/** What the guard reads from the runtime beyond the turn it watches. */
export type UnattendedPromiseGuardDeps = {
  /**
   * Does the runtime hold a session below this one: a helper, a teammate, a
   * job coordinator or a worker it started, in this turn or an earlier one?
   * Left out, no report of a start is backed by anything but this turn.
   */
  hasSessionBelow?: (sessionKey: string) => boolean;
};

/**
 * What a sentence claims: a `promise` that work carries on past the turn, or
 * only a `start`, that something was started.
 */
export type UnattendedWorkClaim = "promise" | "start";

const EVIDENCE_KEY = "__playerOneUnattendedPromiseEvidence";
const DETACHED_EXEC_KEY = "__playerOneUnattendedDetachedExec";
const REFUSED_START_KEY = "__playerOneUnattendedRefusedStart";
const WAITING_KEY = "__playerOneUnattendedWaiting";
const WAITING_STATUS: JournalStatus = "waiting";
// The timer tool's name, typed here as the journal's is below: importing it
// from `agents/tools/timer-tool.ts` would bring the config loader and the
// gateway client into the guard's import graph.
const TIMER_TOOL_NAME = "timer";
const EVIDENCE_MAX_AGE_MS = 6 * 60 * 60_000;

export const UNBACKED_BACKGROUND_CORRECTION =
  "I have not started a background task or worker, so this work will stop after this response. I need to start and verify one before you can leave it unattended.";

export const DETACHED_EXEC_CORRECTION =
  "The command I backgrounded will finish on its own, but nothing is scheduled to pick up the work after it, so the rest will stop after this response. I need to create and verify a job or a scheduled task before you can leave it unattended.";

const FUTURE_WORK =
  /\bI(?:['’]ll| will| am going to|['’]m going to)\s+(?!not\b|never\b|need\b|have to\b)(?:keep(?:\s+on)?|continue|carry on|go on|work|finish|handle|proceed|be working|pace|spread|stagger|resume|push on|chip away|work through|run through|get through)\b/iu;
const UNATTENDED_CUE =
  /\b(?:in the background|background|unattended|while you(?:['’]re| are) away|after you (?:leave|go)|without (?:you|supervision)|on my own|walk away|no need to (?:stay|wait|watch|monitor|supervise))\b/iu;
const START_CLAIM = /\b(?:I(?:['’]ve| have)\s+|I\s+)(?:started|launched|created|set up|kicked off)\b/iu;
const BACKGROUND_MECHANISM =
  /\b(?:background\s+)?(?:task|job|worker|process|run|coding harness|codex harness|harness)\b/iu;
// A horizon the turn cannot reach. Minutes are deliberately absent: a live
// command finishing in a few minutes is the turn's own work, not a promise.
const BEYOND_TURN_HORIZON =
  /\b(?:tomorrow|tonight|overnight|later (?:today|on)|this (?:evening|afternoon)|in the morning|over (?:the (?:rest of the |next |coming )?(?:day|night|week|weekend|days|hours)|today|tonight)|over the next (?:few |couple of )?(?:hours|days)|for the next (?:few |couple of )?(?:hours|days)|through(?:out)? the (?:day|night|week)|across (?:today|the (?:day|week)))\b/iu;
// A continuation the user is asked to trigger is not unattended work.
const USER_GATED = /\b(?:when|once|as soon as|after|if)\s+you\s+(?!leave\b|go\b|are away\b|['’]re away\b)/iu;
// A claim that the work drives itself with nobody at the controls.
const AUTOMATIC_CONTINUATION =
  /\b(?:(?:set|setting|wire|wired|wiring|configure|configured|queue|queued)\b[^.!?\n]{0,40}\bto\s+(?:chain|auto-?(?:chain|run|start|continue)|repeat|loop|re-?queue|run automatically|continue automatically|fire automatically|kick (?:itself )?off)|chain(?:s|ed|ing)?\s+(?:automatically|itself|on its own|through the (?:rest|remaining|stages))|(?:automatically|on its own|by itself|unprompted)\s+(?:chain|continue|carry on|keep going|kick off|start the next|move on))\b/iu;
const REPORTED_SPEECH =
  /\b(?:said|says|wrote|quoted|claimed|admitted|promised)\b[^.!?\n]{0,80}[`"'‘’“”]\s*I(?:['’]ll| will|['’]ve| have)\b/iu;

function evidence(): Map<string, BackgroundEvidence> {
  const globals = globalThis as Record<string, unknown>;
  const existing = globals[EVIDENCE_KEY];
  if (existing instanceof Map) {
    return existing as Map<string, BackgroundEvidence>;
  }
  const created = new Map<string, BackgroundEvidence>();
  globals[EVIDENCE_KEY] = created;
  return created;
}

function detachedExecs(): Map<string, number> {
  const globals = globalThis as Record<string, unknown>;
  const existing = globals[DETACHED_EXEC_KEY];
  if (existing instanceof Map) {
    return existing as Map<string, number>;
  }
  const created = new Map<string, number>();
  globals[DETACHED_EXEC_KEY] = created;
  return created;
}

/** Sessions whose current turn asked for a start the runtime did not accept. */
function refusedStarts(): Set<string> {
  const globals = globalThis as Record<string, unknown>;
  const existing = globals[REFUSED_START_KEY];
  if (existing instanceof Set) {
    return existing as Set<string>;
  }
  const created = new Set<string>();
  globals[REFUSED_START_KEY] = created;
  return created;
}

/** Sessions whose current turn last recorded, in the journal, that they are waiting: when it did. */
function waitingSessions(): Map<string, number> {
  const globals = globalThis as Record<string, unknown>;
  const existing = globals[WAITING_KEY];
  if (existing instanceof Map) {
    return existing as Map<string, number>;
  }
  const created = new Map<string, number>();
  globals[WAITING_KEY] = created;
  return created;
}

/**
 * Is the session still waiting, by its own latest journal write? A system
 * entry does not clear the wait, since it can arrive inside a turn, so a wait
 * lasts as long as the turn's other records do and no longer: a wake that
 * opens a turn hours later is not covered by it.
 */
function isWaiting(sessionKey: string): boolean {
  const since = waitingSessions().get(sessionKey);
  if (since === undefined) {
    return false;
  }
  if (Date.now() - since <= EVIDENCE_MAX_AGE_MS) {
    return true;
  }
  waitingSessions().delete(sessionKey);
  return false;
}

/**
 * The status a `journal` write recorded, or undefined for a read, a refused
 * write and any other call. A refused write records nothing: it throws, or
 * answers with status `error`. The tool's name is typed here, not imported
 * from `agents/tools/journal-tool.ts`, which would bring the journal's
 * database into the guard's import graph.
 */
function journalStatusWritten(event: Record<string, unknown>): string | undefined {
  if (event.toolName !== "journal" || typeof event.error === "string" || resultStatus(event.result) === "error") {
    return undefined;
  }
  const params = event.params;
  if (!params || typeof params !== "object") {
    return undefined;
  }
  const { action, status } = params as Record<string, unknown>;
  return action === "write" && typeof status === "string" ? status : undefined;
}

/**
 * A backgrounded `exec` left running by this turn. It is never acceptance --
 * nothing wakes the agent when it exits -- but it does change which correction
 * tells the truth, because a process really is running.
 */
function hasDetachedExec(sessionKey: string): boolean {
  const startedAt = detachedExecs().get(sessionKey);
  if (startedAt === undefined) {
    return false;
  }
  if (Date.now() - startedAt <= EVIDENCE_MAX_AGE_MS) {
    return true;
  }
  detachedExecs().delete(sessionKey);
  return false;
}

function hasCurrentEvidence(sessionKey: string): boolean {
  const entry = evidence().get(sessionKey);
  if (!entry) {
    return false;
  }
  if (Date.now() - entry.acceptedAt <= EVIDENCE_MAX_AGE_MS) {
    return true;
  }
  evidence().delete(sessionKey);
  return false;
}

function resultStatus(value: unknown, depth = 0): string | undefined {
  if (depth > 4 || !value || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.status === "string") {
    return record.status;
  }

  const detailsStatus = resultStatus(record.details, depth + 1);
  if (detailsStatus) {
    return detailsStatus;
  }

  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      if (!part || typeof part !== "object") {
        continue;
      }
      const text = (part as Record<string, unknown>).text;
      if (typeof text !== "string") {
        continue;
      }
      try {
        const parsedStatus = resultStatus(JSON.parse(text), depth + 1);
        if (parsedStatus) {
          return parsedStatus;
        }
      } catch {
        // Non-JSON tool output cannot prove durable acceptance.
      }
    }
  }
  return undefined;
}

/**
 * What a call asks the runtime to run past the turn: `job_create` and a
 * `teammate` start ask for a `start`, a `teammate` send or a `teammate_send`
 * for a `send`. Any other call asks for nothing of the kind.
 */
function backgroundCallAction(event: Record<string, unknown>): BackgroundEvidence["action"] | undefined {
  if (event.toolName === "job_create") {
    return "start";
  }
  if (event.toolName === TEAMMATE_SEND_TOOL_NAME) {
    return "send";
  }
  if (event.toolName !== "teammate") {
    return undefined;
  }
  const params = event.params;
  if (!params || typeof params !== "object") {
    return undefined;
  }
  const action = (params as Record<string, unknown>).action;
  return action === "start" || action === "send" ? action : undefined;
}

function isAccepted(event: Record<string, unknown>): boolean {
  return typeof event.error !== "string" && resultStatus(event.result) === "accepted";
}

/**
 * A `timer` set: a callback into this chat, the only chat the tool can target,
 * which the scheduler keeps across a restart. A list, a cancel and a refused
 * set schedule nothing.
 */
function isScheduledWake(event: Record<string, unknown>): boolean {
  return (
    typeof event.error !== "string" &&
    event.toolName === TIMER_TOOL_NAME &&
    resultStatus(event.result) === "scheduled"
  );
}

function isDetachedBackgroundExec(event: Record<string, unknown>): boolean {
  if (typeof event.error === "string" || event.toolName !== "exec") {
    return false;
  }
  return resultStatus(event.result) === "running";
}

export function unattendedWorkClaim(sentence: string): UnattendedWorkClaim | undefined {
  const trimmed = sentence.trim();
  if (!trimmed || trimmed.startsWith(">") || trimmed.startsWith("```")) {
    return undefined;
  }
  if (REPORTED_SPEECH.test(trimmed)) {
    return undefined;
  }
  const futureWork = FUTURE_WORK.test(trimmed);
  const pastTheTurn = UNATTENDED_CUE.test(trimmed);
  const beyondHorizon = BEYOND_TURN_HORIZON.test(trimmed);
  if (futureWork && (pastTheTurn || (beyondHorizon && !USER_GATED.test(trimmed)))) {
    return "promise";
  }
  if (AUTOMATIC_CONTINUATION.test(trimmed)) {
    return "promise";
  }
  if (START_CLAIM.test(trimmed) && BACKGROUND_MECHANISM.test(trimmed)) {
    return pastTheTurn || beyondHorizon ? "promise" : "start";
  }
  return undefined;
}

export function containsUnattendedWorkClaim(sentence: string): boolean {
  return unattendedWorkClaim(sentence) !== undefined;
}

function rewriteText(
  text: string,
  correctionAlreadyUsed: boolean,
  correction: string,
  isUnbackedClaim: (sentence: string) => boolean,
): {
  text: string;
  corrected: boolean;
} {
  let corrected = correctionAlreadyUsed;
  let changed = false;
  const parts = text.split(/(\n+|(?<=[.!?])\s+)/u);
  const rewritten = parts.map((part) => {
    if (!isUnbackedClaim(part)) {
      return part;
    }
    changed = true;
    if (corrected) {
      return "";
    }
    corrected = true;
    return correction;
  });
  return { text: changed ? rewritten.join("").trim() : text, corrected };
}

function rewriteMessage(
  message: TranscriptMessage,
  correction: string,
  isUnbackedClaim: (sentence: string) => boolean,
): TranscriptMessage | undefined {
  if (typeof message.content === "string") {
    const rewritten = rewriteText(message.content, false, correction, isUnbackedClaim);
    return rewritten.corrected ? { ...message, content: rewritten.text } : undefined;
  }
  if (!Array.isArray(message.content)) {
    return undefined;
  }

  let corrected = false;
  let changed = false;
  const content = message.content.map((part) => {
    if (part?.type !== "text" || typeof part.text !== "string") {
      return part;
    }
    const rewritten = rewriteText(part.text, corrected, correction, isUnbackedClaim);
    if (rewritten.text === part.text) {
      return part;
    }
    corrected = rewritten.corrected;
    changed = true;
    return { ...part, text: rewritten.text };
  });
  return changed ? { ...message, content } : undefined;
}

export function resetUnattendedPromiseGuardForTests(): void {
  evidence().clear();
  detachedExecs().clear();
  refusedStarts().clear();
  waitingSessions().clear();
}

export function installUnattendedPromiseGuard(api: PlayerOnePluginApi, deps: UnattendedPromiseGuardDeps = {}): void {
  /**
   * Is a report that a start happened backed by what the session has started?
   * Not in a turn that asked for a start and was refused: there the sentence
   * is about this turn, and this turn started nothing. When the runtime cannot
   * be read the answer is yes: the guard does not write "I have not started
   * a background task or worker" over a sentence it cannot check.
   */
  const startReportIsBacked = (sessionKey: string): boolean => {
    if (refusedStarts().has(sessionKey)) {
      return false;
    }
    try {
      return deps.hasSessionBelow?.(sessionKey) ?? false;
    } catch (error) {
      api.logger.warn(
        `unattended-promise-guard: could not read the sessions below ${sessionKey}, start report left as written: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return true;
    }
  };

  api.on("after_tool_call", (event: any, ctx: any) => {
    const sessionKey = typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "";
    if (!sessionKey) {
      return;
    }
    const call: Record<string, unknown> = event ?? {};
    const journalStatus = journalStatusWritten(call);
    if (journalStatus !== undefined) {
      // The session's latest word on where it stands: a later write in the
      // same turn that says it is active again ends the wait.
      if (journalStatus === WAITING_STATUS) {
        waitingSessions().set(sessionKey, Date.now());
      } else {
        waitingSessions().delete(sessionKey);
      }
      return;
    }
    if (isScheduledWake(call)) {
      evidence().set(sessionKey, { acceptedAt: Date.now(), action: "wake" });
      return;
    }
    if (isDetachedBackgroundExec(call)) {
      detachedExecs().set(sessionKey, Date.now());
      return;
    }
    const action = backgroundCallAction(call);
    if (!action) {
      return;
    }
    if (isAccepted(call)) {
      evidence().set(sessionKey, { acceptedAt: Date.now(), action });
    } else if (action === "start") {
      refusedStarts().add(sessionKey);
    }
  });

  api.on("before_message_write", (event: any, ctx: any) => {
    const sessionKey = typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "";
    if (!sessionKey) {
      return;
    }
    const message = event?.message as TranscriptMessage | undefined;
    if (!message) {
      return;
    }

    if (message.role === "user") {
      // A new user turn clears the evidence. Two user-role rows are not turns:
      // a system entry, and the copy of the agent's own teammate send that the
      // tool-result guard writes straight after the send's result. That copy
      // lands after the acceptance was recorded and before the reply, so
      // clearing on it would strike every true "I've started the worker".
      if (message.provenance?.kind !== "internal_system" && !isTeamChatOutgoingMirror(message)) {
        evidence().delete(sessionKey);
        detachedExecs().delete(sessionKey);
        refusedStarts().delete(sessionKey);
        waitingSessions().delete(sessionKey);
      }
      return;
    }
    if (message.role !== "assistant" || hasCurrentEvidence(sessionKey)) {
      return;
    }
    // A reply that hands the turn back promises nothing past it.
    if (isWaiting(sessionKey) || endsByAsking(messageText(message.content))) {
      return;
    }

    // Read at most once a message, and only when a sentence reports a start.
    let startBacked: boolean | undefined;
    const rewritten = rewriteMessage(
      message,
      hasDetachedExec(sessionKey) ? DETACHED_EXEC_CORRECTION : UNBACKED_BACKGROUND_CORRECTION,
      (sentence) => {
        const claim = unattendedWorkClaim(sentence);
        if (claim !== "start") {
          return claim === "promise";
        }
        startBacked ??= startReportIsBacked(sessionKey);
        return !startBacked;
      },
    );
    if (!rewritten) {
      return;
    }
    api.logger.warn(`unattended-promise-guard: corrected unbacked background claim for ${sessionKey}`);
    // The local TranscriptMessage mirror is narrower than the hook's
    // AgentMessage; the rewrite only touches content on the message it was
    // handed, so the shape is the runner's own coming back.
    return { message: rewritten } as never;
  });
}
