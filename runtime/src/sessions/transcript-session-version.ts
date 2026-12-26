import fs from "node:fs";
import { openTranscriptSync } from "./transcript-file.js";

/** The Player One session version a transcript's header states, for a chat whose row can't say it. */
export function readTranscriptPlayerOneSessionVersion(transcriptPath: string | undefined): number | undefined {
  if (!transcriptPath) {
    return undefined;
  }
  let fd: number | undefined;
  try {
    fd = openTranscriptSync(transcriptPath);
    const buffer = Buffer.alloc(16 * 1024);
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const text = buffer.toString("utf-8", 0, bytesRead);
    const line = text.slice(0, text.indexOf("\n") >= 0 ? text.indexOf("\n") : text.length).trim();
    if (!line) {
      return undefined;
    }
    const header = JSON.parse(line) as Record<string, unknown>;
    const version = header.type === "session" ? header.playerOneSessionVersion : undefined;
    return typeof version === "number" && Number.isSafeInteger(version) && version > 0 ? version : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}
