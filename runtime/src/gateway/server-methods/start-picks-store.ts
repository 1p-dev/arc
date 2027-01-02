/**
 * Puts a message's picks (`start-picks.ts`) on its chat's row before the message runs, by the rules `sessions.patch`
 * stores them with, and says what became of each.
 */
import { randomUUID } from "node:crypto";
import type { ModelCatalogEntry } from "../../agents/model-catalog.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { mergeSessionEntry, type SessionEntry, updateSessionStoreKeys } from "../../config/sessions.js";
import { chatRowHasStarted } from "../../sessions/chat-started.js";
import { formatModelFitRefusal } from "../../sessions/model-fit-check.js";
import { announceSessionSettingsChange, type SessionSettingsDelta } from "../../sessions/settings-change.js";
import { pinStartSkills } from "../../sessions/start-skills.js";
import { writePickEndNotice } from "../pick-end-notice.js";
import { ErrorCodes, type ErrorShape, errorShape } from "../protocol/index.js";
import { migrateAndPruneGatewaySessionStoreKey, resolveGatewaySessionStoreTarget } from "../session-utils.js";
import { applySessionsPatchToStore, type SessionPatchModelRefusal } from "../sessions-patch.js";
import { appendModelFitRefusalSystemEntry } from "../system-entry.js";
import type { StartPicks } from "./start-picks.js";

export type AppliedStartPicks = {
  entry: SessionEntry;
  /** The names of the picks the chat now has, as the message named them. */
  appliedOverrides: string[];
  changes?: SessionSettingsDelta;
  pickEnd?: string;
  modelRefused?: SessionPatchModelRefusal;
};

/** What an accepted message answers about its picks. */
export type StartPicksAnswer = { appliedOverrides: string[]; modelRefused?: { message: string } };

/** Why a model was refused, in words. A model too small for the chat comes with its numbers only. */
export function modelRefusalText(refusal: SessionPatchModelRefusal): string {
  return refusal.kind === "MODEL_TOO_SMALL" ? formatModelFitRefusal(refusal) : refusal.message;
}

export function startPicksAnswer(applied: AppliedStartPicks): StartPicksAnswer {
  return {
    appliedOverrides: applied.appliedOverrides,
    ...(applied.modelRefused ? { modelRefused: { message: modelRefusalText(applied.modelRefused) } } : {}),
  };
}

/** The row of a chat the operator starts on Auto: an agent's unspent start no longer speaks for it. */
function startedOnAuto(entry: SessionEntry): SessionEntry {
  const { autoModelStartedByAgent: _agentStart, ...operatorStart } = entry;
  return { ...operatorStart, autoModelPending: true };
}

/** Applies the picks to the row `store` holds under `storeKey`. On a refusal the store is left as it was. */
export async function applyStartPicks(params: {
  cfg: PlayerOneConfig;
  store: Record<string, SessionEntry>;
  storePath: string;
  storeKey: string;
  picks: StartPicks;
  newChat: boolean;
  /** Auto was asked as the chat's place was settled (`auto-before-start.ts`): its first turn doesn't ask again. */
  autoAnswered?: boolean;
  /** Refuse the message, storing none of its picks, where its model is refused. */
  modelMustApply?: boolean;
  loadGatewayModelCatalog?: () => Promise<ModelCatalogEntry[]>;
}): Promise<({ ok: true } & AppliedStartPicks) | { ok: false; error: ErrorShape }> {
  const { store, storeKey, picks } = params;
  const before = store[storeKey];
  let entry = before;
  if (picks.skills) {
    entry = { ...entry, loadedSkills: pinStartSkills(entry.loadedSkills, picks.skills) };
  }
  // Auto chooses only for a chat with no pin: a chat already pinned keeps it.
  const startsOnAuto = picks.onAuto && !params.autoAnswered && !entry.modelOverride;
  store[storeKey] = entry;
  const named = picks.named.filter((name) => name !== "autoModel" || startsOnAuto || params.autoAnswered);
  // The model is Auto's by now, or that of the place the chat started at: a pick cleared with the message takes neither.
  const { model, ...others } = picks.patch ?? {};
  const patch = params.autoAnswered && model === null ? others : picks.patch;
  if (!patch) {
    entry = startsOnAuto ? startedOnAuto(entry) : entry;
    store[storeKey] = entry;
    return { ok: true, entry, appliedOverrides: named };
  }
  const patched = await applySessionsPatchToStore({
    cfg: params.cfg,
    store,
    storePath: params.storePath,
    storeKey,
    patch: { key: storeKey, ...patch },
    ...(params.newChat ? { newChat: true } : {}),
    // The message may have waited in the queue, and doesn't say since when: any move Arc made before counts as made since.
    pickedAt: 0,
    ...(params.loadGatewayModelCatalog ? { loadGatewayModelCatalog: params.loadGatewayModelCatalog } : {}),
  });
  if (!patched.ok) {
    store[storeKey] = before;
    return patched;
  }
  if (patched.modelRefused && params.modelMustApply) {
    store[storeKey] = before;
    return { ok: false, error: errorShape(ErrorCodes.INVALID_REQUEST, modelRefusalText(patched.modelRefused)) };
  }
  // After the patch: a cleared model that comes with Auto would end the start on it (`sessions-patch.ts`).
  entry = startsOnAuto ? startedOnAuto(patched.entry) : patched.entry;
  store[storeKey] = entry;
  return {
    ok: true,
    entry,
    // A refused model leaves the chat on the one it has, and the message still runs.
    appliedOverrides: patched.modelRefused ? named.filter((name) => name !== "model") : named,
    ...(patched.changes ? { changes: patched.changes } : {}),
    ...(patched.pickEnd ? { pickEnd: patched.pickEnd } : {}),
    ...(patched.modelRefused ? { modelRefused: patched.modelRefused } : {}),
  };
}

/** Tells the chat what its stored picks changed, ahead of the message that brought them. */
export async function announceStartPicks(params: {
  sessionKey: string;
  storePath?: string;
  agentId: string;
  messageId: string;
  applied: AppliedStartPicks;
}): Promise<{ ok: true } | { ok: false; error: ErrorShape }> {
  const { sessionKey, applied } = params;
  writePickEndNotice(sessionKey, applied.pickEnd);
  if (applied.changes) {
    announceSessionSettingsChange({ sessionKey, delta: applied.changes });
  }
  if (!applied.modelRefused) {
    return { ok: true };
  }
  const appended = await appendModelFitRefusalSystemEntry({
    sessionKey,
    refusal: applied.modelRefused,
    idempotencyKey: `${params.messageId}:model-refused:${applied.modelRefused.candidate}`,
    sessionEntry: applied.entry,
    ...(params.storePath ? { storePath: params.storePath } : {}),
    agentId: params.agentId,
  });
  return appended.ok
    ? { ok: true }
    : {
        ok: false,
        error: errorShape(
          ErrorCodes.UNAVAILABLE,
          `Model switch refusal could not be recorded: ${appended.error ?? "unknown error"}`,
        ),
      };
}

/**
 * Stores the picks for a door that writes no row of its own before its message runs, making the row of a new chat.
 * A refusal leaves the row as it was, and a new chat with none.
 */
export async function storeStartPicks(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  picks: StartPicks;
  newSessionMessageOrigin?: "api" | "operator";
  autoAnswered?: boolean;
  modelMustApply?: boolean;
  loadGatewayModelCatalog?: () => Promise<ModelCatalogEntry[]>;
}): Promise<{ ok: true; applied: AppliedStartPicks; storePath: string } | { ok: false; error: ErrorShape }> {
  const { cfg, sessionKey, picks } = params;
  const target = resolveGatewaySessionStoreTarget({ cfg, key: sessionKey });
  const applied = await updateSessionStoreKeys({
    storePath: target.storePath,
    caller: "gateway:start-picks",
    sessionKeys: target.storeKeys,
    mutate: async (store) => {
      const { primaryKey } = migrateAndPruneGatewaySessionStoreKey({ cfg, key: sessionKey, store });
      const existing = store[primaryKey];
      const { startRefused: _startsNow, ...row } = mergeSessionEntry(existing, {
        sessionId: existing?.sessionId ?? randomUUID(),
        updatedAt: Date.now(),
        ...(!existing && params.newSessionMessageOrigin ? { messageOrigin: params.newSessionMessageOrigin } : {}),
      });
      store[primaryKey] = row;
      const result = await applyStartPicks({
        cfg,
        store,
        storePath: target.storePath,
        storeKey: primaryKey,
        picks,
        newChat: !chatRowHasStarted(existing),
        ...(params.autoAnswered ? { autoAnswered: true } : {}),
        ...(params.modelMustApply ? { modelMustApply: true } : {}),
        ...(params.loadGatewayModelCatalog ? { loadGatewayModelCatalog: params.loadGatewayModelCatalog } : {}),
      });
      if (!result.ok) {
        if (existing) {
          store[primaryKey] = existing;
        } else {
          delete store[primaryKey];
        }
      }
      return result;
    },
  });
  return applied.ok ? { ok: true, applied, storePath: target.storePath } : applied;
}
