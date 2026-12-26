import type { SessionEntry } from "../../config/sessions.js";

/**
 * A run that names its own model (an API call, a plugin) uses that model once. It reads the chat's saved model and
 * account from a copy of the chat's row, so nothing it moves or drops for itself is saved on the chat.
 */

const CHOICE_FIELDS = [
  "providerOverride",
  "modelOverride",
  "authProfileOverride",
  "authProfileOverrideSource",
  "authProfileOverrideCompactionCount",
] as const satisfies ReadonlyArray<keyof SessionEntry>;

/** Pure. `entry` with the model and account of `choice`. */
export function withChoiceOf(entry: SessionEntry, choice: SessionEntry): SessionEntry {
  const next: SessionEntry = { ...entry };
  for (const field of CHOICE_FIELDS) {
    delete next[field];
    if (choice[field] !== undefined) {
      Object.assign(next, { [field]: choice[field] });
    }
  }
  return next;
}

/**
 * Pure. Whether the account a run with its own model is placed on becomes the chat's: only on a chat with no account
 * yet, so that its runs stay on one account from the first. The run's model must be of the chat's own provider, and the
 * chat's saved model must be the one this run read.
 */
export function mayKeepFirstAccount(params: {
  saved: SessionEntry;
  run: SessionEntry | undefined;
  chatProvider: string;
  runProvider: string;
}): boolean {
  const { saved, run } = params;
  return (
    !saved.authProfileOverride?.trim() &&
    params.chatProvider === params.runProvider &&
    saved.providerOverride === run?.providerOverride &&
    saved.modelOverride === run?.modelOverride
  );
}
