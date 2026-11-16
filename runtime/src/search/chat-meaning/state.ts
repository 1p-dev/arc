import { playerOneStatePath } from "../../canon/paths.js";
import type { EmbeddingBinding } from "../../embeddings/binding.js";
import { loadJsonFile, saveJsonFileAtomic } from "../../infra/json-file.js";

/**
 * "Search chats by meaning": the operator's switch and the model its vectors
 * are bound to (private-repo/1p/plans/semantic-chat-search/sections/02-the-built-in-chat-provider.md).
 *
 * One switch for the instance (operator decision, 2026-11-15: per instance,
 * since every per-chat rule applies to a meaning hit exactly as to a keyword
 * hit, so one switch mixes no audiences). Off by default.
 *
 * The binding is the model the vectors are made with. Switching on binds it to
 * the first routable embedding model that can serve, and only a rebuild the
 * operator confirms moves it: not a reorder of the embeddings list, not a
 * provider switched off, not an embedding error. Switching off keeps the
 * binding and the vectors, so switching on again carries on where it stopped.
 *
 * The file is the instance's own (`chat-meaning.json` in the state dir), carried
 * by a backup; the vectors themselves live in the search indexer and are made
 * again from the chats when it is rebuilt.
 */

export type ChatMeaningState = {
  on: boolean;
  binding: EmbeddingBinding | null;
  /** When the switch or the binding last changed, ISO. */
  changedAt?: string;
};

export const CHAT_MEANING_STATE_FILE = "chat-meaning.json";

const OFF: ChatMeaningState = { on: false, binding: null };

export type ChatMeaningStore = {
  read: () => ChatMeaningState;
  write: (state: ChatMeaningState) => void;
};

function statePath(): string {
  return playerOneStatePath(CHAT_MEANING_STATE_FILE);
}

/** What the file holds, read leniently: anything that is not a well-formed binding is no binding. */
export function parseChatMeaningState(raw: unknown): ChatMeaningState {
  if (!raw || typeof raw !== "object") {
    return OFF;
  }
  const value = raw as Record<string, unknown>;
  const binding = value.binding as Record<string, unknown> | null | undefined;
  const wellFormed =
    binding &&
    typeof binding === "object" &&
    typeof binding.provider === "string" &&
    binding.provider.length > 0 &&
    typeof binding.model === "string" &&
    binding.model.length > 0;
  const dims = wellFormed ? binding.outputDimensionality : undefined;
  return {
    on: value.on === true,
    binding: wellFormed
      ? {
          provider: binding.provider as string,
          model: binding.model as string,
          ...(typeof dims === "number" && Number.isInteger(dims) && dims > 0 ? { outputDimensionality: dims } : {}),
        }
      : null,
    ...(typeof value.changedAt === "string" ? { changedAt: value.changedAt } : {}),
  };
}

export const fileChatMeaningStore: ChatMeaningStore = {
  read: () => parseChatMeaningState(loadJsonFile(statePath())),
  write: (state) => saveJsonFileAtomic(statePath(), state),
};
