/**
 * A failure's full reason, as one chat may read it. An inside owner chat (`insideSessionPassesOn`, not software or
 * non-owner/outside) reads it whole. A contact's chat, a group's, one hosted for somebody else, a software caller's,
 * a non-owner or outside turn, an unknown reader, and a sandboxed agent's read the neutral sentence.
 */

import { ownRunFailureReason } from "../gateway/run-failure-reason.js";
import { shortenOwnerFailureIn } from "../sessions/owner-failure-text.js";
import { isSoftwareSessionKey } from "../sessions/session-key-utils.js";
import {
  readSessionLastTurnOrigin,
  readSessionLastTurnRecorded,
  readSessionOrigin,
  readSessionStartedBy,
} from "../sessions/session-origin.js";
import { readSessionLastTurn } from "./pi-embedded-runner/run/session-last-turn.js";
import { insideSessionPassesOn } from "./tools/policy/inside-session.js";
import { isOutsideTurnForGate } from "./tools/policy/outside-turn-gate.js";

export type FailureTextChatReader = {
  sessionKey?: string;
  sandboxed?: boolean;
  outsideTurn?: boolean;
  senderIsOwner?: boolean;
  runId?: string;
};

function sessionRecordShowsOutside(sessionKey: string): boolean {
  try {
    if (readSessionStartedBy(sessionKey)) {
      return true;
    }
    const rowOrigin = readSessionOrigin(sessionKey);
    if (rowOrigin !== undefined && rowOrigin !== "operator") {
      return true;
    }
    const last = readSessionLastTurn([sessionKey]);
    if (last) {
      if (last.senderIsOwner === false) {
        return true;
      }
      const lastOrigin = last.inputProvenance?.origin ?? last.messageOrigin;
      if (lastOrigin !== undefined && lastOrigin !== "operator") {
        return true;
      }
      if (lastOrigin === undefined && last.senderIsOwner !== true) {
        return true;
      }
      return false;
    }
    if (readSessionLastTurnRecorded(sessionKey)) {
      return readSessionLastTurnOrigin(sessionKey) !== "operator";
    }
    return false;
  } catch {
    return true;
  }
}

function chatMayReadOwnerFailure(reader: string | FailureTextChatReader | undefined): boolean {
  const opts: FailureTextChatReader = typeof reader === "string" ? { sessionKey: reader } : (reader ?? {});
  const key = opts.sessionKey?.trim();
  if (!key) {
    return false;
  }
  if (opts.sandboxed === true || opts.senderIsOwner === false || opts.outsideTurn === true) {
    return false;
  }
  const runId = opts.runId?.trim();
  if (runId && isOutsideTurnForGate({ runId })) {
    return false;
  }
  if (isSoftwareSessionKey(key) || !insideSessionPassesOn(key)) {
    return false;
  }
  return !sessionRecordShowsOutside(key);
}

/** Text, or an answer holding text, that may carry a led reason. */
export function failureTextForChat<T>(value: T, reader: string | FailureTextChatReader | undefined): T {
  const short = shortenOwnerFailureIn(value);
  return short === value || chatMayReadOwnerFailure(reader) ? value : short;
}

/** Why a run failed, for the chat that is told of it; `answered` is what `agent.wait` said. */
export function runFailureForChat(params: {
  runId: string;
  answered: string | undefined;
  readerSessionKey: string | undefined;
  sandboxed?: boolean;
  outsideTurn?: boolean;
  senderIsOwner?: boolean;
  callerRunId?: string;
}): string | undefined {
  const { runId, answered, readerSessionKey, sandboxed, outsideTurn, senderIsOwner, callerRunId } = params;
  return failureTextForChat(ownRunFailureReason(runId, answered), {
    sessionKey: readerSessionKey,
    sandboxed,
    outsideTurn,
    senderIsOwner,
    runId: callerRunId,
  });
}

/** A tool whose answers can hold a led reason (a flow run's events, Engram's faults), as this chat's agent may read it. */
export function withFailureTextForChat<Tool, Args extends unknown[], Answer>(
  tool: Tool & { execute: (...args: Args) => Promise<Answer> },
  reader: string | FailureTextChatReader | undefined,
) {
  return {
    ...tool,
    execute: async (...args: Args): Promise<Answer> => failureTextForChat(await tool.execute(...args), reader),
  };
}
