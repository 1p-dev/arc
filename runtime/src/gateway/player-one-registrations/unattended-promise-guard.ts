// The guard on claims that work carries on after the turn ends.
//
// The rule: a reply may say the work continues once the turn is over only when
// that turn has produced a mechanism that can actually run it -- an accepted
// `job_create`, or an accepted `teammate` start/send. Nothing else counts. A
// backgrounded or detached `exec` is explicitly not one of them: the process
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
// Out of scope: a turn that simply stops with stages left and says nothing
// about them. There is no false statement to correct, so that silent stop
// belongs to the turn-completion work, not here.

import type { PlayerOnePluginApi } from "../../plugins/types.js";
import { isTeamChatOutgoingMirror } from "../../sessions/team-chat.js";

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
  action: "start" | "send";
};

const EVIDENCE_KEY = "__playerOneUnattendedPromiseEvidence";
const DETACHED_EXEC_KEY = "__playerOneUnattendedDetachedExec";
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

function isAcceptedBackgroundTurn(event: Record<string, unknown>): event is Record<string, unknown> & {
  params: Record<string, unknown>;
} {
  if (typeof event.error === "string") {
    return false;
  }
  if (event.toolName === "job_create") {
    return resultStatus(event.result) === "accepted";
  }
  if (event.toolName !== "teammate") {
    return false;
  }
  const params = event.params;
  if (!params || typeof params !== "object") {
    return false;
  }
  const action = (params as Record<string, unknown>).action;
  if (action !== "start" && action !== "send") {
    return false;
  }
  return resultStatus(event.result) === "accepted";
}

function isDetachedBackgroundExec(event: Record<string, unknown>): boolean {
  if (typeof event.error === "string" || event.toolName !== "exec") {
    return false;
  }
  return resultStatus(event.result) === "running";
}

export function containsUnattendedWorkClaim(sentence: string): boolean {
  const trimmed = sentence.trim();
  if (!trimmed || trimmed.startsWith(">") || trimmed.startsWith("```")) {
    return false;
  }
  if (REPORTED_SPEECH.test(trimmed)) {
    return false;
  }
  if (FUTURE_WORK.test(trimmed) && UNATTENDED_CUE.test(trimmed)) {
    return true;
  }
  if (START_CLAIM.test(trimmed) && BACKGROUND_MECHANISM.test(trimmed)) {
    return true;
  }
  if (FUTURE_WORK.test(trimmed) && BEYOND_TURN_HORIZON.test(trimmed) && !USER_GATED.test(trimmed)) {
    return true;
  }
  return AUTOMATIC_CONTINUATION.test(trimmed);
}

function rewriteText(
  text: string,
  correctionAlreadyUsed: boolean,
  correction: string,
): {
  text: string;
  corrected: boolean;
} {
  let corrected = correctionAlreadyUsed;
  let changed = false;
  const parts = text.split(/(\n+|(?<=[.!?])\s+)/u);
  const rewritten = parts.map((part) => {
    if (!containsUnattendedWorkClaim(part)) {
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

function rewriteMessage(message: TranscriptMessage, correction: string): TranscriptMessage | undefined {
  if (typeof message.content === "string") {
    const rewritten = rewriteText(message.content, false, correction);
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
    const rewritten = rewriteText(part.text, corrected, correction);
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
}

export function installUnattendedPromiseGuard(api: PlayerOnePluginApi): void {
  api.on("after_tool_call", (event: any, ctx: any) => {
    const sessionKey = typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "";
    if (!sessionKey) {
      return;
    }
    if (isDetachedBackgroundExec(event ?? {})) {
      detachedExecs().set(sessionKey, Date.now());
      return;
    }
    if (!isAcceptedBackgroundTurn(event ?? {})) {
      return;
    }
    evidence().set(sessionKey, {
      acceptedAt: Date.now(),
      action: event.toolName === "job_create" ? "start" : (event.params.action as "start" | "send"),
    });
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
      }
      return;
    }
    if (message.role !== "assistant" || hasCurrentEvidence(sessionKey)) {
      return;
    }

    const rewritten = rewriteMessage(
      message,
      hasDetachedExec(sessionKey) ? DETACHED_EXEC_CORRECTION : UNBACKED_BACKGROUND_CORRECTION,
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
