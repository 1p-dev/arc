import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { loadJsonFile, saveJsonFileAtomic } from "../infra/json-file.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { COMPACTION_REQUEST_SOURCE_VALUES, type CompactionRequestSource } from "./compaction-status.js";

/**
 * The compactions a stopping gateway did not make: one asked for at a turn's
 * end is refused, or cut short, once the gateway drains. Each is noted here
 * and asked for once more after the next start
 * (`gateway/compaction-after-restart.ts`).
 *
 * One small file beside `active-runs.json`, best effort like it: a failure is
 * logged and never reaches the turn. Session keys and ids only.
 */

const log = createSubsystemLogger("compaction/after-restart");

const MAX_NOTED = 100;

export type CompactionRefusedAtRestart = {
  sessionKey: string;
  /** The transcript it was asked for: a chat reset since has another. */
  sessionId: string;
  source: CompactionRequestSource;
  /** Pin ids confirmed when an agent asked. */
  confirmedPins?: readonly string[];
  refusedAt: number;
};

function notedPath(): string {
  return path.join(resolveStateDir(), "compactions-refused-at-restart.json");
}

function isNoted(value: unknown): value is CompactionRefusedAtRestart {
  if (!value || typeof value !== "object") {
    return false;
  }
  const noted = value as Record<string, unknown>;
  return (
    typeof noted.sessionKey === "string" &&
    typeof noted.sessionId === "string" &&
    (COMPACTION_REQUEST_SOURCE_VALUES as readonly unknown[]).includes(noted.source) &&
    typeof noted.refusedAt === "number" &&
    (noted.confirmedPins === undefined ||
      (Array.isArray(noted.confirmedPins) && noted.confirmedPins.every((pin) => typeof pin === "string")))
  );
}

/** What is noted, oldest first. */
export function listCompactionsRefusedAtRestart(): CompactionRefusedAtRestart[] {
  const stored = loadJsonFile(notedPath());
  return Array.isArray(stored) ? stored.filter(isNoted) : [];
}

function save(noted: readonly CompactionRefusedAtRestart[]): boolean {
  try {
    saveJsonFileAtomic(notedPath(), noted.slice(-MAX_NOTED));
    return true;
  } catch (error) {
    log.warn(`evt=compaction_after_restart_not_saved error=${error instanceof Error ? error.name : typeof error}`);
    return false;
  }
}

/** Notes one compaction per session, the latest asked for. */
export function noteCompactionRefusedAtRestart(refused: CompactionRefusedAtRestart): void {
  const others = listCompactionsRefusedAtRestart().filter((noted) => noted.sessionKey !== refused.sessionKey);
  save([...others, refused]);
  log.info(`evt=compaction_refused_at_restart session=${refused.sessionKey} source=${refused.source}`);
}

/** Whether nothing is noted for the session any more: false when the file could not be written. */
export function forgetCompactionRefusedAtRestart(sessionKey: string): boolean {
  const noted = listCompactionsRefusedAtRestart();
  const left = noted.filter((entry) => entry.sessionKey !== sessionKey);
  return left.length === noted.length || save(left);
}
