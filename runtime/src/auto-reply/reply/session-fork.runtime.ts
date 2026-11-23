import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { resolveSessionFilePath } from "../../config/sessions/paths.js";
import { createSessionTranscriptHeader } from "../../config/sessions/transcript-header.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { refuseTranscriptLink } from "../../sessions/transcript-file.js";

export function forkSessionFromParentRuntime(params: {
  parentEntry: SessionEntry;
  agentId: string;
  sessionsDir: string;
}): { sessionId: string; sessionFile: string } | null {
  const parentSessionFile = resolveSessionFilePath(params.parentEntry.sessionId, params.parentEntry, {
    agentId: params.agentId,
    sessionsDir: params.sessionsDir,
  });
  if (!parentSessionFile || !fs.existsSync(parentSessionFile)) {
    return null;
  }
  try {
    refuseTranscriptLink(parentSessionFile);
    const manager = SessionManager.open(parentSessionFile);
    const leafId = manager.getLeafId();
    if (leafId) {
      const sessionFile = manager.createBranchedSession(leafId) ?? manager.getSessionFile();
      const sessionId = manager.getSessionId();
      if (sessionFile && sessionId) {
        return { sessionId, sessionFile };
      }
    }
    const sessionId = crypto.randomUUID();
    const timestamp = new Date().toISOString();
    const fileTimestamp = timestamp.replace(/[:.]/g, "-");
    const sessionFile = path.join(manager.getSessionDir(), `${fileTimestamp}_${sessionId}.jsonl`);
    const header = createSessionTranscriptHeader({
      sessionId,
      timestamp,
      cwd: manager.getCwd(),
      parentSession: parentSessionFile,
      playerOneSessionVersion: params.parentEntry.playerOneSessionVersion,
    });
    fs.writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, {
      encoding: "utf-8",
      mode: 0o600,
      flag: "wx",
    });
    return { sessionId, sessionFile };
  } catch {
    return null;
  }
}
