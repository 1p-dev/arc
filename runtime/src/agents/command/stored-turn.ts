import { isCommandLaneCancelled } from "../../process/command-queue.js";
import type { AgentCommandOpts } from "./types.js";

/**
 * Whether a stored turn (`AgentCommandOpts.storedTurn`) was stopped or replaced before anything of it left. Its caller
 * says so where the message waits, so the turn ends without a failure notice of its own.
 */
export function storedTurnEndsUnsent(opts: Pick<AgentCommandOpts, "storedTurn">, error: unknown): boolean {
  return opts.storedTurn?.nothingLeft() === true && isCommandLaneCancelled(error);
}

type Check = () => void | Promise<void>;

/** The checks that are there, as one: each is waited for, and one that throws lets no later one start. */
export function checksInOrder(...checks: ReadonlyArray<Check | undefined>): Check | undefined {
  const all = checks.flatMap((check) => check ?? []);
  if (all.length < 2) {
    return all[0];
  }
  return async () => {
    for (const check of all) {
      await check();
    }
  };
}
