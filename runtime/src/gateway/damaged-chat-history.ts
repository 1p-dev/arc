import fs from "node:fs";
import path from "node:path";
import { sessionIndexGetSessionId } from "../chat-catalog/session-index.js";
import { readTranscriptPlayerOneSessionVersion } from "../sessions/transcript-session-version.js";
import { resolveSessionTranscriptCandidates } from "./session-utils.js";

export type DamagedChatTranscript = { sessionId: string; filePath: string; playerOneSessionVersion?: number };

/** A chat whose row is damaged is still read: the catalogue names its conversation, and the transcript its version. */
export function findDamagedChatTranscript(storePath: string, canonicalKey: string): DamagedChatTranscript | undefined {
  const sessionId = sessionIndexGetSessionId(canonicalKey);
  const filePath = sessionId
    ? resolveSessionTranscriptCandidates(sessionId, storePath).find((candidate) => fs.existsSync(candidate))
    : undefined;
  if (!sessionId || !filePath) {
    return undefined;
  }
  const playerOneSessionVersion = readTranscriptPlayerOneSessionVersion(filePath);
  return {
    sessionId,
    filePath: path.resolve(filePath),
    ...(playerOneSessionVersion !== undefined ? { playerOneSessionVersion } : {}),
  };
}
