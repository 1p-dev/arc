/**
 * Append a user/assistant message to a session transcript through the one
 * SessionManager the agent runtime reads with, and prove it landed.
 *
 * Split out of `plugin-sdk/session-transcript.ts` by plugin-migration chunk 09
 * series B: `chat.appendMessage` became a core runtime handler and a runtime
 * module must not import its own plugin-sdk seam to reach the writer. The
 * subpath re-exports these three names, so the plugin boundary is unchanged.
 */
import fs from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { flushSessionManagerWithoutAssistant } from "../agents/pi-embedded-runner/session-manager-init.js";
import { openTranscriptSync, refuseTranscriptLink } from "./transcript-file.js";
import { installSessionTranscriptSeqTracker } from "./transcript-seq.js";

export type TranscriptAppendableMessage = Parameters<ReturnType<(typeof SessionManager)["open"]>["appendMessage"]>[0];

function assertTranscriptEntryPersisted(params: {
  sessionFilePath: string;
  sessionManager: SessionManager;
  messageId: string;
}): void {
  const entry = params.sessionManager.getEntries().find((candidate) => candidate.id === params.messageId);
  if (!entry) {
    throw new Error(`Transcript append did not create entry ${params.messageId}`);
  }

  // Read only the expected tail record. Session transcripts can be large, and
  // a successful append must leave this entry as the final complete JSONL row.
  const expected = Buffer.from(`${JSON.stringify(entry)}\n`, "utf8");
  let fileHandle: number | undefined;
  try {
    fileHandle = openTranscriptSync(params.sessionFilePath);
    const fileSize = fs.fstatSync(fileHandle).size;
    if (fileSize < expected.length) {
      throw new Error(`Transcript append was not persisted: ${params.messageId}`);
    }

    const actual = Buffer.allocUnsafe(expected.length);
    let bytesRead = 0;
    while (bytesRead < actual.length) {
      const count = fs.readSync(
        fileHandle,
        actual,
        bytesRead,
        actual.length - bytesRead,
        fileSize - actual.length + bytesRead,
      );
      if (count === 0) {
        break;
      }
      bytesRead += count;
    }
    if (bytesRead !== actual.length || !actual.equals(expected)) {
      throw new Error(`Transcript append was not persisted: ${params.messageId}`);
    }
  } finally {
    if (fileHandle !== undefined) {
      fs.closeSync(fileHandle);
    }
  }
}

/**
 * Append a message to the session transcript at `sessionFilePath` as a child
 * of the current leaf (parentId chain kept intact). Returns the new entry id.
 */
export function appendTranscriptMessage(sessionFilePath: string, message: TranscriptAppendableMessage): string {
  refuseTranscriptLink(sessionFilePath);
  const sessionManager = SessionManager.open(sessionFilePath);
  installSessionTranscriptSeqTracker(sessionManager);
  const messageId = sessionManager.appendMessage(message);
  flushSessionManagerWithoutAssistant(sessionManager);
  assertTranscriptEntryPersisted({ sessionFilePath, sessionManager, messageId });
  return messageId;
}
