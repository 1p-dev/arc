/**
 * A chat in the Trash gives up its label. Labels are unique within an agent's
 * store, and a teammate's or a coding harness's label is its position, so a
 * trashed chat that kept its own refused every later start under that label
 * with a bare `label already in use` (roll 51: a trashed `lc-harness`).
 *
 * - **Moved to the Trash** (`freeTrashedChatLabels`, after `trash.move`
 *   commits): the chat keeps `<label>~<short id>` (`movedLabel`, as an ended
 *   holder replaced in its position does), and its own label is kept beside
 *   it as `trashedLabel`.
 * - **Restored** (`restoreTrashedChatLabels`, after the restore commits): the
 *   label comes back when no other chat holds it; when one does, the chat
 *   keeps the suffixed label, so the two never clash. Moved to the Trash again,
 *   it keeps that label as it is, with no second suffix.
 *
 * Both run under the store's lock, read the labels held there, and are best
 * effort: a write that fails leaves the label where it was, which is a label
 * not freed (or not given back), never a chat lost, and is logged. The Trash
 * record and its proof say nothing of labels, so a restore never depends on
 * this.
 *
 * A chat moved to the Trash before this module keeps its label until it is
 * restored or deleted; `trashedLabelHolderNote` names that case in the refusal.
 */

import { loadConfig } from "../config/io.js";
import {
  findSessionEntriesByLabel,
  resolveStorePath,
  type SessionEntry,
  SessionStore,
  updateSessionStoreKeys,
} from "../config/sessions.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { movedLabel, movedLabelSuffix } from "../sessions/session-label.js";
import { isChatGenerationTrashed } from "./store.js";

const log = createSubsystemLogger("trash");

type LabelChange = (params: { storePath: string; sessionKey: string; entry: SessionEntry }) => SessionEntry | undefined;

/** The keys grouped by the agent store they live in. */
function keysByStore(sessionKeys: readonly string[]): Map<string, string[]> {
  const cfg = loadConfig();
  const byStore = new Map<string, string[]>();
  for (const raw of sessionKeys) {
    const key = raw.trim();
    if (!key) {
      continue;
    }
    const storePath = resolveStorePath(cfg.session?.store, { agentId: resolveAgentIdFromSessionKey(key) });
    byStore.set(storePath, [...(byStore.get(storePath) ?? []), key]);
  }
  return byStore;
}

async function changeLabels(params: {
  sessionKeys: readonly string[];
  caller: string;
  /** Read first, outside the lock: most chats have no label, and theirs take no write. */
  concerns: (entry: SessionEntry) => boolean;
  change: LabelChange;
}): Promise<number> {
  let changed = 0;
  let stores: Map<string, string[]>;
  try {
    stores = keysByStore(params.sessionKeys);
  } catch (error) {
    log.warn(`evt=trash-label-failed caller=${params.caller} error=${formatErrorMessage(error)}`);
    return 0;
  }
  for (const [storePath, all] of stores) {
    try {
      const keys = all.filter((key) => {
        const entry = SessionStore.get(storePath, key);
        return entry ? params.concerns(entry) : false;
      });
      if (keys.length === 0) {
        continue;
      }
      const wanted = new Set(keys.map((key) => key.toLowerCase()));
      changed += await updateSessionStoreKeys({
        storePath,
        caller: params.caller,
        sessionKeys: keys,
        mutate: (store) => {
          let count = 0;
          for (const [sessionKey, entry] of Object.entries(store)) {
            if (!entry || !wanted.has(sessionKey.toLowerCase())) {
              continue;
            }
            const next = params.change({ storePath, sessionKey, entry });
            if (next) {
              store[sessionKey] = next;
              count += 1;
            }
          }
          return count;
        },
      });
    } catch (error) {
      log.warn(`evt=trash-label-failed caller=${params.caller} error=${formatErrorMessage(error)}`);
    }
  }
  return changed;
}

/** After a move to the Trash: each chat keeps `<label>~<short id>`, and its label is free. */
export async function freeTrashedChatLabels(sessionKeys: readonly string[]): Promise<number> {
  const freed = await changeLabels({
    sessionKeys,
    caller: "trash:label-free",
    concerns: (entry) => Boolean(entry.label?.trim()) && !entry.trashedLabel,
    change: ({ storePath, sessionKey, entry }) => {
      const label = entry.label?.trim();
      // Already given up, by an earlier move of the same tree.
      if (!label || entry.trashedLabel) {
        return undefined;
      }
      // Already its own `~<id>`: a restore found its label taken and left the
      // suffix. Nobody else asks for that label, so it stays, with no second
      // suffix (roll 52: `lc-harness-52~02e93c21~02e93c21`).
      if (label.endsWith(movedLabelSuffix(sessionKey, entry.sessionId))) {
        return undefined;
      }
      const kept = movedLabel(label, sessionKey, entry.sessionId);
      if (SessionStore.isLabelTaken(storePath, kept, sessionKey)) {
        log.info(`evt=trash-label-kept reason=suffix-taken session=${sessionKey}`);
        return undefined;
      }
      return { ...entry, label: kept, trashedLabel: label };
    },
  });
  if (freed > 0) {
    log.info(`evt=trash-label-freed count=${freed}`);
  }
  return freed;
}

/** After a restore: each chat takes its label back, unless another chat has taken it since. */
export async function restoreTrashedChatLabels(sessionKeys: readonly string[]): Promise<number> {
  let kept = 0;
  const restored = await changeLabels({
    sessionKeys,
    caller: "trash:label-restore",
    concerns: (entry) => Boolean(entry.trashedLabel?.trim()),
    change: ({ storePath, sessionKey, entry }) => {
      const label = entry.trashedLabel?.trim();
      if (!label) {
        return undefined;
      }
      const { trashedLabel: _given, ...rest } = entry;
      if (SessionStore.isLabelTaken(storePath, label, sessionKey)) {
        kept += 1;
        return rest;
      }
      return { ...rest, label };
    },
  });
  if (restored > 0) {
    log.info(`evt=trash-label-restored count=${restored - kept} keptSuffix=${kept}`);
  }
  return restored;
}

/**
 * What a refused label says when only chats in the Trash hold it (one moved
 * there before labels were freed on the move, or whose freeing failed), or
 * undefined when a live chat holds it.
 */
export function trashedLabelHolderNote(params: {
  storePath: string;
  agentId: string;
  label: string;
  exceptKey?: string;
}): string | undefined {
  try {
    const except = params.exceptKey?.trim().toLowerCase();
    const holders = findSessionEntriesByLabel(
      [{ storePath: params.storePath, agentId: params.agentId }],
      params.label,
    ).filter((holder) => holder.sessionKey.toLowerCase() !== except);
    const inTrash = (holder: (typeof holders)[number]) => {
      const sessionId = holder.entry.sessionId?.trim();
      return sessionId ? isChatGenerationTrashed(holder.sessionKey, sessionId) : false;
    };
    return holders.length > 0 && holders.every(inTrash)
      ? "A chat in the Trash holds it: delete that chat from the Trash, or restore it and rename it, or choose another label."
      : undefined;
  } catch {
    return undefined;
  }
}
