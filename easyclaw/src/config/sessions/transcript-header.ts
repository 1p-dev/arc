import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent/core/session-manager";
import { CURRENT_EASY_SESSION_VERSION } from "./types.js";

export type SessionTranscriptHeader = {
  type: "session";
  version: number;
  easySessionVersion?: number;
  id: string;
  timestamp: string;
  cwd: string;
  parentSession?: string;
};

export type EasySessionTranscriptHeader = SessionTranscriptHeader & {
  easySessionVersion: number;
};

/** Build a transcript header, preserving an Easy version only when the caller
 * knows which session generation owns the file. */
export function createSessionTranscriptHeader(params: {
  sessionId: string;
  cwd?: string;
  timestamp?: string;
  parentSession?: string;
  easySessionVersion?: number;
}): SessionTranscriptHeader {
  const easySessionVersion =
    typeof params.easySessionVersion === "number" &&
    Number.isSafeInteger(params.easySessionVersion) &&
    params.easySessionVersion > 0
      ? params.easySessionVersion
      : undefined;
  return {
    type: "session",
    version: CURRENT_SESSION_VERSION,
    id: params.sessionId,
    timestamp: params.timestamp ?? new Date().toISOString(),
    cwd: params.cwd ?? process.cwd(),
    ...(easySessionVersion !== undefined ? { easySessionVersion } : {}),
    ...(params.parentSession ? { parentSession: params.parentSession } : {}),
  };
}

/** Build the canonical header for a newly created Easy conversation. */
export function createEasySessionTranscriptHeader(params: {
  sessionId: string;
  cwd?: string;
  timestamp?: string;
  parentSession?: string;
}): EasySessionTranscriptHeader {
  return createSessionTranscriptHeader({
    ...params,
    easySessionVersion: CURRENT_EASY_SESSION_VERSION,
  }) as EasySessionTranscriptHeader;
}
