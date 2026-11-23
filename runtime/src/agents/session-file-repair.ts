import fs from "node:fs/promises";
import path from "node:path";
import { readTranscriptFile } from "../sessions/transcript-file.js";
import { readTranscriptLinesOffLoop } from "../sessions/transcript-line-stream.js";

type RepairReport = {
  repaired: boolean;
  droppedLines: number;
  backupPath?: string;
  reason?: string;
};

function isSessionHeader(entry: unknown): entry is { type: string; id: string } {
  if (!entry || typeof entry !== "object") {
    return false;
  }
  const record = entry as { type?: unknown; id?: unknown };
  return record.type === "session" && typeof record.id === "string" && record.id.length > 0;
}

export async function repairSessionFileIfNeeded(params: {
  sessionFile: string;
  warn?: (message: string) => void;
}): Promise<RepairReport> {
  const sessionFile = params.sessionFile.trim();
  if (!sessionFile) {
    return { repaired: false, droppedLines: 0, reason: "missing session file" };
  }

  // THE SCAN IS STREAMED, and only the repair itself materialises the file.
  //
  // This ran `fs.readFile(sessionFile, "utf-8")`, then `split(/\r?\n/)`, then a
  // `JSON.parse` per line -- on EVERY turn and every compaction, immediately
  // before the session is opened. The read is asynchronous; the split and the
  // parse are not, and they are linear in the transcript. Measured on this box
  // against a 96 MB transcript with a warm page cache: 336 ms to read, 370 ms
  // to split into 96,562 strings, 848 ms to parse them, and a single
  // event-loop block of 1221 ms -- nearly three times what pi's own loader
  // costs on the same file, and paid before it. That is the larger half of the
  // 0.3.197 tenant's `blocked for 12848ms ... session:agent:main:main
  // (1 task(s), 12948ms)` with `queueAhead=0`.
  //
  // Nothing in the common case needs the file in memory. What the scan needs is
  // three facts -- is there a parseable entry at all, is the first one a session
  // header, and did any line fail to parse -- and each is answerable a line at a
  // time. `readTranscriptLinesOffLoop` supplies the lines in 1 MB chunks with an
  // await between them, so the parse is sliced instead of summed.
  //
  // The REPAIR path below is unchanged, deliberately: it is rare (it needs a
  // malformed line), it rewrites a file, and its output is byte for byte what it
  // has always been. It re-reads the file, which under the session write lock
  // every caller holds is the same file the scan saw.
  let droppedLines = 0;
  let parsedEntries = 0;
  let firstEntry: unknown;
  try {
    await readTranscriptLinesOffLoop(sessionFile, (line) => {
      if (!line.trim()) {
        return;
      }
      try {
        const entry = JSON.parse(line);
        if (parsedEntries === 0) {
          firstEntry = entry;
        }
        parsedEntries += 1;
      } catch {
        droppedLines += 1;
      }
    });
  } catch (err) {
    const code = (err as { code?: unknown } | undefined)?.code;
    if (code === "ENOENT") {
      return { repaired: false, droppedLines: 0, reason: "missing session file" };
    }
    const reason = `failed to read session file: ${err instanceof Error ? err.message : "unknown error"}`;
    params.warn?.(`session file repair skipped: ${reason} (${path.basename(sessionFile)})`);
    return { repaired: false, droppedLines: 0, reason };
  }

  if (parsedEntries === 0) {
    return { repaired: false, droppedLines, reason: "empty session file" };
  }

  if (!isSessionHeader(firstEntry)) {
    params.warn?.(`session file repair skipped: invalid session header (${path.basename(sessionFile)})`);
    return { repaired: false, droppedLines, reason: "invalid session header" };
  }

  if (droppedLines === 0) {
    return { repaired: false, droppedLines: 0 };
  }

  let content: string;
  try {
    // turn-path: whole-read allowed because this is the repair itself, not the
    // scan: it is reached only after the streamed scan above found a malformed
    // line, it rewrites the file, and its output is byte for byte what it has
    // always been (93d0935e9).
    content = await readTranscriptFile(sessionFile);
  } catch (err) {
    const reason = `failed to read session file: ${err instanceof Error ? err.message : "unknown error"}`;
    params.warn?.(`session file repair skipped: ${reason} (${path.basename(sessionFile)})`);
    return { repaired: false, droppedLines, reason };
  }
  const entries: unknown[] = [];
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    try {
      entries.push(JSON.parse(line));
    } catch {
      // Counted by the scan above; this pass only has to leave it out.
    }
  }
  const cleaned = `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
  const backupPath = `${sessionFile}.bak-${process.pid}-${Date.now()}`;
  const tmpPath = `${sessionFile}.repair-${process.pid}-${Date.now()}.tmp`;
  try {
    const stat = await fs.stat(sessionFile).catch(() => null);
    await fs.writeFile(backupPath, content, "utf-8");
    if (stat) {
      await fs.chmod(backupPath, stat.mode);
    }
    await fs.writeFile(tmpPath, cleaned, "utf-8");
    if (stat) {
      await fs.chmod(tmpPath, stat.mode);
    }
    await fs.rename(tmpPath, sessionFile);
  } catch (err) {
    try {
      await fs.unlink(tmpPath);
    } catch (cleanupErr) {
      params.warn?.(
        `session file repair cleanup failed: ${cleanupErr instanceof Error ? cleanupErr.message : "unknown error"} (${path.basename(
          tmpPath,
        )})`,
      );
    }
    return {
      repaired: false,
      droppedLines,
      reason: `repair failed: ${err instanceof Error ? err.message : "unknown error"}`,
    };
  }

  params.warn?.(`session file repaired: dropped ${droppedLines} malformed line(s) (${path.basename(sessionFile)})`);
  return { repaired: true, droppedLines, backupPath };
}
