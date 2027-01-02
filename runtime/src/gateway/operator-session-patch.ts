import { resolveDefaultAgentId } from "../agents/agent-scope.js";
import { loadModelCatalog, type ModelCatalogEntry } from "../agents/model-catalog.js";
import { resolveSessionLane } from "../agents/pi-embedded-runner/lanes.js";
import { offerRunModelSwitch } from "../agents/pi-embedded-runner/run/model-switch-seam.js";
import type { ThinkLevel } from "../auto-reply/thinking.js";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { updateSessionStoreKeys } from "../config/sessions.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getQueueSize, isLaneHeld } from "../process/command-queue.js";
import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import { formatModelFitRefusal } from "../sessions/model-fit-check.js";
import { projectSessionLineage } from "../sessions/session-lineage-stamp.js";
import { announceSessionSettingsChange } from "../sessions/settings-change.js";
import { rearmIdleCompactionCheck } from "./idle-compaction-running.js";
import { writePickEndNotice } from "./pick-end-notice.js";
import {
  ErrorCodes,
  type ErrorShape,
  errorShape,
  type SessionsPatchParams,
  validateSessionsPatchParams,
} from "./protocol/index.js";
import { releaseSessionCooldownWaitIfModelRoutable } from "./session-cooldown-release.js";
import {
  loadSessionEntry,
  migrateAndPruneGatewaySessionStoreKey,
  resolveGatewaySessionStoreTarget,
  resolveSessionModelRef,
  resolveSessionThinkingState,
} from "./session-utils.js";
import { applySessionsPatchToStore, type SessionPatchModelRefusal } from "./sessions-patch.js";
import { appendModelFitRefusalSystemEntry } from "./system-entry.js";

const log = createSubsystemLogger("gateway/operator-session-patch");

export type OperatorSessionPatchModelRefusal = {
  kind: string;
  candidate: string;
  required?: number;
  candidateContextWindow?: number;
  reason?: string;
  canBill?: boolean;
  message: string;
};

export type OperatorSessionPatchResult =
  | {
      ok: true;
      entry: SessionEntry;
      modelRefused?: OperatorSessionPatchModelRefusal;
    }
  | { ok: false; error: ErrorShape };

/**
 * In-process session patch helper for server-verified operator model pins (never exposed as an RPC and never
 * controlled by a wire flag). Used by trusted server paths that already verified operator authority in-process
 * (`subagent-spawn.ts` for operator `/subagents spawn --model` and operator-configured `subagents.model`, and
 * `chat-send-harness-model.ts` after its own scope/grant/owner gate) so external `sessions.patch` RPCs stay strict.
 */
export async function applyOperatorSessionPatch(params: {
  key: string;
  patch: Omit<SessionsPatchParams, "key" | "initiatedBy">;
  cfg?: PlayerOneConfig;
  loadGatewayModelCatalog?: () => Promise<ModelCatalogEntry[]>;
  /**
   * Optional post-patch check run inside the session-store lock before persistence. Returning an ErrorShape restores
   * the store snapshot and aborts without writing or announcing any change.
   */
  acceptEntry?: (result: { entry: SessionEntry; modelRefused?: SessionPatchModelRefusal }) => ErrorShape | undefined;
}): Promise<OperatorSessionPatchResult> {
  const candidate: Record<string, unknown> = {
    ...params.patch,
    key: params.key,
  };
  delete candidate.initiatedBy;
  if (!validateSessionsPatchParams(candidate)) {
    return {
      ok: false,
      error: errorShape(ErrorCodes.INVALID_REQUEST, "invalid sessions.patch params"),
    };
  }
  const cfg = params.cfg ?? loadConfig();
  const target = resolveGatewaySessionStoreTarget({ cfg, key: params.key });
  const loadCatalog = params.loadGatewayModelCatalog ?? (async () => await loadModelCatalog({ config: cfg }));

  const applied = await updateSessionStoreKeys({
    storePath: target.storePath,
    caller: "gateway:operator-session-patch",
    sessionKeys: target.storeKeys,
    mutate: async (store) => {
      const snapshot = params.acceptEntry ? new Map(Object.entries(store)) : undefined;
      const { primaryKey } = migrateAndPruneGatewaySessionStoreKey({
        cfg,
        key: params.key,
        store,
      });
      const result = await applySessionsPatchToStore({
        cfg,
        store,
        storePath: target.storePath,
        storeKey: primaryKey,
        patch: candidate,
        loadGatewayModelCatalog: loadCatalog,
      });
      if (result.ok && params.acceptEntry) {
        const rejected = params.acceptEntry({ entry: result.entry, modelRefused: result.modelRefused });
        if (rejected) {
          if (snapshot) {
            for (const existingKey of Object.keys(store)) {
              if (!snapshot.has(existingKey)) {
                delete store[existingKey];
              }
            }
            for (const [existingKey, existingEntry] of snapshot) {
              store[existingKey] = existingEntry;
            }
          }
          return { ok: false as const, error: rejected };
        }
      }
      return result;
    },
  });
  if (!applied.ok) {
    return { ok: false, error: applied.error };
  }

  projectSessionLineage(target.canonicalKey, applied.lineage);
  writePickEndNotice(target.canonicalKey, applied.pickEnd);

  const parsed = parseAgentSessionKey(target.canonicalKey ?? params.key);
  const agentId = normalizeAgentId(parsed?.agentId ?? resolveDefaultAgentId(cfg));
  const resolved = resolveSessionModelRef(cfg, applied.entry, agentId);
  const thinking = resolveSessionThinkingState({
    cfg,
    entry: applied.entry,
    agentId,
    catalog: await loadCatalog(),
    sessionKey: target.canonicalKey ?? params.key,
  });

  const modelRefused: OperatorSessionPatchModelRefusal | undefined = applied.modelRefused
    ? applied.modelRefused.kind === "MODEL_TOO_SMALL"
      ? {
          kind: applied.modelRefused.kind,
          candidate: applied.modelRefused.candidate,
          required: applied.modelRefused.required,
          candidateContextWindow: applied.modelRefused.candidateContextWindow,
          ...(applied.modelRefused.reason ? { reason: applied.modelRefused.reason } : {}),
          ...(applied.modelRefused.canBill !== undefined ? { canBill: applied.modelRefused.canBill } : {}),
          message: formatModelFitRefusal(applied.modelRefused),
        }
      : {
          kind: applied.modelRefused.kind,
          candidate: applied.modelRefused.candidate,
          ...(applied.modelRefused.reason ? { reason: applied.modelRefused.reason } : {}),
          ...(applied.modelRefused.canBill !== undefined ? { canBill: applied.modelRefused.canBill } : {}),
          message: applied.modelRefused.message,
        }
    : undefined;

  if (applied.modelRefused) {
    const sessionLane = resolveSessionLane(target.canonicalKey);
    const laneBusy = getQueueSize(sessionLane) > 0 || isLaneHeld(sessionLane);
    const appending = appendModelFitRefusalSystemEntry({
      sessionKey: target.canonicalKey,
      refusal: applied.modelRefused,
      sessionEntry: applied.entry,
      storePath: target.storePath,
      agentId,
    });
    if (laneBusy) {
      const failed = (error: string) =>
        log.warn(`evt=model_refusal_entry_failed key=${target.canonicalKey ?? params.key} error=${error}`);
      void appending
        .then((appended) => {
          if (!appended.ok) {
            failed(appended.error ?? "unknown error");
          }
        })
        .catch((error: unknown) => failed(error instanceof Error ? error.message : String(error)));
    } else {
      const appended = await appending;
      if (!appended.ok) {
        return {
          ok: false,
          error: errorShape(
            ErrorCodes.UNAVAILABLE,
            `Model switch refusal could not be recorded: ${appended.error ?? "unknown error"}`,
          ),
        };
      }
    }
  }

  let entry = applied.entry;
  if (
    !applied.modelRefused &&
    (candidate.model !== undefined || applied.changes?.model !== undefined) &&
    resolved.provider &&
    resolved.model
  ) {
    const releasedCooldown = await releaseSessionCooldownWaitIfModelRoutable({
      cfg,
      sessionKey: target.canonicalKey,
      entry,
      provider: resolved.provider,
      model: resolved.model,
    }).catch(() => false);
    if (releasedCooldown) {
      const refreshed = loadSessionEntry(target.canonicalKey).entry;
      if (refreshed) {
        entry = refreshed;
      }
    }
  }

  if (
    !applied.modelRefused &&
    (candidate.model !== undefined || candidate.thinkingLevel !== undefined) &&
    resolved.provider &&
    resolved.model
  ) {
    offerRunModelSwitch(target.canonicalKey ?? params.key, {
      provider: resolved.provider,
      model: resolved.model,
      ...(thinking.level ? { thinkLevel: thinking.level as ThinkLevel } : {}),
    });
  }

  if (applied.changes) {
    announceSessionSettingsChange({
      sessionKey: target.canonicalKey,
      delta: applied.changes,
    });
    if (applied.changes.compaction) {
      rearmIdleCompactionCheck(target.canonicalKey);
    }
  }

  return {
    ok: true,
    entry,
    ...(modelRefused ? { modelRefused } : {}),
  };
}
