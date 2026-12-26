/**
 * Writes the press on the stored card. It is on disk before the message is run, so a double click, another window or a
 * restart finds it and starts nothing more.
 *
 * Only the card's own line changes. Its id, parent and sequence stay, as when a credential is taken out of a transcript
 * (`sessions/transcript-redaction.ts`), and the file is replaced whole, in the session's lane.
 */

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createWriteStream, renameSync, statSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as readline from "node:readline";
import { resolveSessionLane } from "../../agents/pi-embedded-runner/lanes.js";
import { acquireSessionWriteLock } from "../../agents/session-write-lock.js";
import { enqueueCommandInLane } from "../../process/command-queue.js";
import { emitSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { createTranscriptReadStream } from "../../sessions/transcript-file.js";
import { invalidateSessionTranscriptMutation } from "../../sessions/transcript-mutations.js";
import { classifyTranscriptSeqEntry } from "../../sessions/transcript-records.js";
import { readTranscriptEntries } from "../../ui-cards/transcript-entries.js";
import { addUnsentRun, type CardPress, cardDataOf, chatWentOnAfter, readPress } from "./stored-card.js";

type StoredLine = { id?: unknown; message?: Record<string, unknown> };
type PressedLine = StoredLine & { message: Record<string, unknown> };

/** The card with the press on it, and its place in the chat, which an open window needs to put it in its row. */
type PressedCard = { message: Record<string, unknown>; seq: number };

function parseLine(line: string): StoredLine | undefined {
  try {
    return JSON.parse(line) as StoredLine;
  } catch {
    return undefined;
  }
}

/** Changes the card's stored data in place, and answers whether it did. */
type CardChange = (card: Record<string, unknown>) => boolean;

function changeCard(entry: StoredLine | undefined, entryId: string, change: CardChange): entry is PressedLine {
  const card = entry?.id === entryId ? cardDataOf(entry.message) : undefined;
  return card !== undefined && change(card);
}

/** How often the card is written again because the transcript grew meanwhile. */
const ATTEMPTS = 3;

/**
 * One rewrite. A notice can be appended outside the session's lane while the copy is made; the copy then lacks it, so
 * it isn't put in place. The size is read and the file replaced in one synchronous step.
 */
async function rewriteCard(
  file: string,
  entryId: string,
  change: CardChange,
): Promise<PressedCard | "grew" | undefined> {
  const before = statSync(file);
  const target = `${file}.tmp.${randomUUID()}`;
  // "wx": a new file, never written through anything already at the path.
  const out = createWriteStream(target, { encoding: "utf-8", flags: "wx", mode: 0o600 });
  const failed = once(out, "error").then(([error]) => {
    throw error;
  });
  failed.catch(() => {});
  let written: PressedCard | undefined;
  let seq = 0;
  try {
    const input = createTranscriptReadStream(file, { encoding: "utf-8" });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        let kept = line;
        if (!written) {
          const entry = parseLine(line);
          seq += classifyTranscriptSeqEntry(entry) === null ? 0 : 1;
          if (changeCard(entry, entryId, change)) {
            written = { message: entry.message, seq };
            kept = JSON.stringify(entry);
          }
        }
        if (!out.write(`${kept}\n`)) {
          await Promise.race([once(out, "drain"), failed]);
        }
      }
    } finally {
      lines.close();
      input.destroy();
    }
    await new Promise<void>((resolve, reject) => {
      out.end((error: Error | null | undefined) => (error ? reject(error) : resolve()));
    });
    if (written) {
      const now = statSync(file);
      if (now.size !== before.size || now.ino !== before.ino) {
        return "grew";
      }
      renameSync(target, file);
      invalidateSessionTranscriptMutation({ path: file, reason: "rewrite" });
    }
    return written;
  } finally {
    out.destroy();
    await fs.rm(target, { force: true });
  }
}

type CardPlace = { transcriptPath: string; sessionKey: string; entryId: string };

/** Answers whether the card was changed. Open windows get it again, under its own id. */
async function writeCard(params: CardPlace, change: CardChange): Promise<boolean> {
  const lock = await acquireSessionWriteLock({ sessionFile: params.transcriptPath });
  let written: Awaited<ReturnType<typeof rewriteCard>> = "grew";
  try {
    for (let attempt = 0; written === "grew" && attempt < ATTEMPTS; attempt += 1) {
      written = await rewriteCard(params.transcriptPath, params.entryId, change);
    }
  } finally {
    await lock.release();
  }
  if (!written || written === "grew") {
    return false;
  }
  emitSessionTranscriptUpdate({
    sessionFile: params.transcriptPath,
    sessionKey: params.sessionKey,
    message: written.message,
    messageId: params.entryId,
    messageSeq: written.seq,
  });
  return true;
}

/**
 * Writes the press on a card that has none, or one whose message was not sent and still waits; the new press then takes
 * the whole place of the old one. Answers whether it is the one now on the card. Call it in the session's lane.
 */
export async function recordCardPress(params: CardPlace & { press: CardPress }): Promise<boolean> {
  return await writeCard(params, (card) => {
    if (card.pressed !== undefined && readPress(card.pressed)?.notSent !== "open") {
      return false;
    }
    card.pressed = params.press;
    return true;
  });
}

/** Notes on the card that its press sent nothing, and answers whether it did. Only for a run nothing can have left. */
export async function recordPressNotSent(params: CardPlace & { runId: string }): Promise<boolean> {
  return await enqueueCommandInLane(
    resolveSessionLane(params.sessionKey),
    async () => {
      const entries = (await readTranscriptEntries(params.transcriptPath)) ?? [];
      const notSent = chatWentOnAfter(entries, params.entryId) ? ("closed" as const) : ("open" as const);
      return await writeCard(params, (card) => {
        const press = readPress(card.pressed);
        if (press?.runId !== params.runId) {
          return false;
        }
        card.pressed = { ...press, notSent };
        addUnsentRun(card, params.runId);
        return true;
      });
    },
    // A restart is one of the ways a run ends before it sent anything.
    { allowWhileDraining: true },
  );
}
