import { accountsLeft } from "../../../config/sessions/account-move.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { RunEmbeddedPiAgentParams } from "./params.js";

/**
 * Puts a run on the account its chat is on now, when it was handed one the chat has left since: a message that was
 * queued while the turn before it moved, the second try after a router's rest, or a compaction that repeats the last
 * turn. Starting on the old account would load the whole history there again. An account a person picked, and a run
 * with a model of its own, are left as they are.
 */
export function followAccountMove(
  run: Pick<
    RunEmbeddedPiAgentParams,
    "allowedProfileIds" | "authProfileId" | "authProfileIdSource" | "authProfileProbe" | "keepSessionAccount"
  >,
  readRow: () => SessionEntry | undefined,
): void {
  const handed = run.authProfileId?.trim();
  if (!handed || run.authProfileIdSource === "user" || run.authProfileProbe || run.keepSessionAccount) {
    return;
  }
  let row: SessionEntry | undefined;
  try {
    row = readRow();
  } catch {
    // The run starts on the account it was handed, as before.
    return;
  }
  const current = row?.authProfileOverride?.trim();
  if (!current || !accountsLeft(row).includes(handed)) {
    return;
  }
  if (run.allowedProfileIds && !run.allowedProfileIds.includes(current)) {
    return;
  }
  run.authProfileId = current;
  run.authProfileIdSource = "auto";
}
