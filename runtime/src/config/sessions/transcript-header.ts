import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent/core/session-manager";
import { CURRENT_PLAYER_ONE_SESSION_VERSION } from "./types.js";

export type SessionTranscriptHeader = {
  type: "session";
  version: number;
  playerOneSessionVersion?: number;
  id: string;
  timestamp: string;
  cwd: string;
  parentSession?: string;
};

export type PlayerOneSessionTranscriptHeader = SessionTranscriptHeader & {
  playerOneSessionVersion: number;
};

/** Build a transcript header, preserving a Player One version only when the caller
 * knows which session generation owns the file. */
export function createSessionTranscriptHeader(params: {
  sessionId: string;
  cwd?: string;
  timestamp?: string;
  parentSession?: string;
  playerOneSessionVersion?: number;
}): SessionTranscriptHeader {
  const playerOneSessionVersion =
    typeof params.playerOneSessionVersion === "number" &&
    Number.isSafeInteger(params.playerOneSessionVersion) &&
    params.playerOneSessionVersion > 0
      ? params.playerOneSessionVersion
      : undefined;
  return {
    type: "session",
    version: CURRENT_SESSION_VERSION,
    id: params.sessionId,
    timestamp: params.timestamp ?? new Date().toISOString(),
    cwd: params.cwd ?? process.cwd(),
    ...(playerOneSessionVersion !== undefined ? { playerOneSessionVersion } : {}),
    ...(params.parentSession ? { parentSession: params.parentSession } : {}),
  };
}

/** Build the canonical header for a newly created Player One conversation. */
export function createPlayerOneSessionTranscriptHeader(params: {
  sessionId: string;
  cwd?: string;
  timestamp?: string;
  parentSession?: string;
}): PlayerOneSessionTranscriptHeader {
  return createSessionTranscriptHeader({
    ...params,
    playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
  }) as PlayerOneSessionTranscriptHeader;
}
