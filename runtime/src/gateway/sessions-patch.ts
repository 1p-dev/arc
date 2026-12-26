import { randomUUID } from "node:crypto";
import { resolveDefaultAgentId } from "../agents/agent-scope.js";
import { ensureAuthProfileStore } from "../agents/auth-profiles.js";
import { anotherAccountServesNow } from "../agents/auth-profiles/another-account.js";
import { virtualAccountServesModel } from "../agents/auth-profiles/virtual-account-fields.js";
import { autoModelUnavailable } from "../agents/auto-model/available.js";
import { evaluateAvailability } from "../agents/availability/evaluate.js";
import type { ModelCatalogEntry } from "../agents/model-catalog.js";
import {
  formatNotRoutablePinRefusal,
  resolveAgentNotRoutablePinRefusal,
  spendAgentNotRoutablePinGrant,
} from "../agents/model-pin-approval.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import {
  type ModelPinRefusal,
  resolveAllowedModelRef,
  resolveDefaultModelForAgent,
  resolveModelPinRefusal,
  resolveSubagentConfiguredModelSelection,
} from "../agents/model-selection.js";
import { isAgentJailed } from "../agents/policy/local-resource-principal.js";
import { normalizeProviderIdForAuth } from "../agents/provider-id.js";
import { accountListsModel } from "../agents/providers/router-account-lists.js";
import {
  checkCrossPayerPoolAccess,
  isChildCoveredByParentOperatorPool,
  resolveActivePoolForContext,
  resolveInheritedPoolIdForChild,
  sessionRowPoolInput,
} from "../agents/routing/active-pool.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  normalizeAccountPoolId,
  readAccountPool,
} from "../agents/routing/pools-store.js";
import { isKnownRole } from "../agents/routing/roles.js";
import {
  payingPoolIdOf,
  rowPoolInheritedFromOperator,
  rowPoolMarkStored,
} from "../agents/routing/session-pool-rule.js";
import { starterPoolRow } from "../agents/routing/starter-pool-row.js";
import { readPoolSpawnGrant, redeemPoolSpawnGrant } from "../agents/routing/store.js";
import { noteVoiceRoutingModelSelection } from "../agents/routing/voice-session.js";
import { sessionSandboxedOrUnknown } from "../agents/sandbox/runtime-status.js";
import {
  type AgentModelCooldownRefusal,
  type AgentModelNotInCatalogueRefusal,
  resolveAgentModelCatalogueRefusal,
  resolveAgentModelCooldownRefusal,
  resolveAgentProviderConnectedRefusal,
} from "../agents/session-model-authority.js";
import { normalizeGroupActivation } from "../auto-reply/group-activation.js";
import {
  formatThinkingLevels,
  normalizeElevatedLevel,
  normalizeFastMode,
  normalizeReasoningLevel,
  normalizeThinkLevel,
  normalizeUsageDisplay,
  reconcileThinkLevel,
  type ThinkLevel,
} from "../auto-reply/thinking.js";
import { type AvailabilityReasonCode, explanationWithoutAccountName } from "../canon/availability-verdict.js";
import { applyCompactionSettingsPatch } from "../config/compaction-settings.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  CURRENT_PLAYER_ONE_SESSION_VERSION,
  findSessionEntriesByLabel,
  isSessionLabelTaken,
  resolveAllAgentSessionStoreTargetsSync,
  type SessionEntry,
} from "../config/sessions.js";
import { setChatFastMode } from "../config/sessions/fast-mode-account.js";
import { isTeamChatDisplayMode, TEAM_CHAT_DISPLAY_MODES } from "../infra/team-chat-display.js";
import { DEFAULT_PROJECT_ID, getProject, getSessionProjectId } from "../projects/store.js";
import {
  isAcpSessionKey,
  isSubagentSessionKey,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../routing/session-key.js";
import {
  readAncestorEntryForArcCompaction,
  resolveArcChildIdleCompactionDefault,
} from "../sessions/arc-compaction-default.js";
import { applyVerboseOverride, parseVerboseOverride } from "../sessions/level-overrides.js";
import { isMessageOrigin } from "../sessions/message-origin.js";
import { assertSessionFitsCandidateModel, type ModelFitRefusal } from "../sessions/model-fit-check.js";
import { applyModelOverrideToSessionEntry } from "../sessions/model-overrides.js";
import {
  type ModelPoolRefusal,
  resolveModelPoolRefusal,
  resolvePoolOfSessionRow,
} from "../sessions/model-pool-refusal.js";
import { pickedAccountEnd } from "../sessions/picked-account-end.js";
import { normalizeSendPolicy } from "../sessions/send-policy.js";
import { parseSessionLabel } from "../sessions/session-label.js";
import { stampEntryLineage } from "../sessions/session-lineage-stamp.js";
import { isInitialSpawnAttachLineage, leadKeyOf, type SessionLineage } from "../sessions/session-lineage.js";
import { originOfSessionRow } from "../sessions/session-origin.js";
import { diffSessionSettings, type SessionSettingsDelta } from "../sessions/settings-change.js";
import { spawnChatDescription } from "../sessions/spawn-chat-identity.js";
import { normalizeScheduledJobs, normalizeScheduledJobsCarrier } from "../sessions/turn-scheduled-jobs.js";
import { turnUseContext } from "../sessions/turn-use-context.js";
import { trashedLabelHolderNote } from "../trash/chat-trash-label.js";
import { ErrorCodes, type ErrorShape, errorShape, type SessionsPatchParams } from "./protocol/index.js";
import { sessionExistsRefusal } from "./session-create-only.js";
import { isStorePathTemplate, resolveSessionStoreKey } from "./session-utils.lookup.js";
import { applyHarnessChatModelPatch } from "./sessions-patch-harness-model.js";

function invalid(message: string): { ok: false; error: ErrorShape } {
  return { ok: false, error: errorShape(ErrorCodes.INVALID_REQUEST, message) };
}

function normalizeExecHost(raw: string): "sandbox" | "gateway" | "node" | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "sandbox" || normalized === "gateway" || normalized === "node") {
    return normalized;
  }
  return undefined;
}

function normalizeExecSecurity(raw: string): "deny" | "allowlist" | "full" | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "deny" || normalized === "allowlist" || normalized === "full") {
    return normalized;
  }
  return undefined;
}

function normalizeExecAsk(raw: string): "off" | "on-miss" | "always" | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "off" || normalized === "on-miss" || normalized === "always") {
    return normalized;
  }
  return undefined;
}

function supportsSpawnLineage(storeKey: string): boolean {
  return isSubagentSessionKey(storeKey) || isAcpSessionKey(storeKey);
}

/**
 * The shortest string that could be a session key.
 *
 * Deliberately NOT another key-format validator (operator ruling, 2026-09-15):
 * key formats vary widely, this repo already carries several validators for
 * them, and one more is the wrong direction. A root is always a key the store
 * already holds, produced by the same code that produced the row's own key, so
 * the only thing worth rejecting here is an empty or obviously truncated value.
 * Which chats BELONG to a team is decided by the lineage rules in
 * sessions/session-lineage.ts, not by this patch gate.
 */
const MIN_SESSION_KEY_LENGTH = 3;

function normalizeSubagentRole(raw: string): "orchestrator" | "leaf" | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "orchestrator" || normalized === "leaf") {
    return normalized;
  }
  return undefined;
}

function normalizeSubagentControlScope(raw: string): "children" | "none" | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "children" || normalized === "none") {
    return normalized;
  }
  return undefined;
}

export type AvailabilityPatchRefusal = {
  kind:
    | "PROVIDER_DISABLED"
    | "POOL_CAPABILITY_DISABLED"
    | "MODEL_DISABLED"
    | "ACCOUNT_NOT_USED_IN_ARC"
    | "ACCOUNT_COOLING";
  candidate: string;
  reason?: AvailabilityReasonCode;
  canBill?: boolean;
  retryAt?: number;
  /** What the chat's agent may read: in a sandboxed session it names no account. */
  message: string;
  /** The operator's sentence, with the account's own name, when `message` leaves it out. */
  operatorMessage?: string;
};

export type SessionPatchModelRefusal = (
  | ModelFitRefusal
  | ModelPinRefusal
  | ModelPoolRefusal
  | AgentModelNotInCatalogueRefusal
  | AgentModelCooldownRefusal
  | AvailabilityPatchRefusal
) & {
  reason?: AvailabilityReasonCode;
  canBill?: boolean;
  retryAt?: number;
};

export async function applySessionsPatchToStore(params: {
  cfg: PlayerOneConfig;
  store: Record<string, SessionEntry>;
  storeKey: string;
  patch: SessionsPatchParams;
  /**
   * The store the patch is being applied to. Supplied, the label-uniqueness
   * check is answered by `idx_sessions_label` instead of by scanning `store`
   * (#735) -- which is what let this applier's callers come off the whole-store
   * read. Omitted, the check falls back to scanning the map it was given, which
   * is what the unit tests hand it.
   */
  storePath?: string;
  /**
   * The chat this one was created under, for the dashboard-created-child path.
   *
   * Deliberately NOT a field of `SessionsPatchParams`: `sessions.create` already
   * validates and canonicalises it, and widening the RPC would let any client
   * set parentage on any chat. It comes through the applier so that path shares
   * the ONE lineage derivation below instead of hand-merging the field after
   * the fact, which is what left a team chat with no depth and no root.
   */
  parentSessionKey?: string;
  /**
   * The project a chat being created is filed in right after this write (`sessions.create`). Its row doesn't say so
   * yet, and the project decides which account pool the chat's model is checked against. Not a patch field either.
   */
  projectId?: string;
  /** The caller made this chat's row in the same write, so `store` already holds it. Not a patch field either. */
  newChat?: boolean;
  /**
   * When the person made the change (epoch ms), for one that waited since; now when left out. Fast mode was turned on at
   * the cost of the account the chat had then (`setChatFastMode`). Not a patch field either.
   */
  pickedAt?: number;
  loadGatewayModelCatalog?: () => Promise<ModelCatalogEntry[]>;
}): Promise<
  | {
      ok: true;
      entry: SessionEntry;
      changes?: SessionSettingsDelta;
      /** Said in the chat once the row is stored (`writePickEndNotice`): the change ended its named account. */
      pickEnd?: string;
      modelRefused?: SessionPatchModelRefusal;
      /**
       * The helper lineage this write left on the row, when it left one.
       *
       * A caller that PERSISTS the entry must hand this to
       * `projectSessionLineage` once the store write has committed: the
       * catalogue projection is how the sidebar, `session_team.get` and the
       * avatar strip learn the chat is a helper, and only `session_start`
       * projects it otherwise -- which is too early for a row that gains its
       * parentage on a later patch.
       */
      lineage?: SessionLineage;
    }
  | { ok: false; error: ErrorShape }
> {
  const { cfg, store, storeKey, patch } = params;
  const now = Date.now();
  const parsedAgent = parseAgentSessionKey(storeKey);
  const sessionAgentId = normalizeAgentId(parsedAgent?.agentId ?? resolveDefaultAgentId(cfg));
  const resolvedDefault = resolveDefaultModelForAgent({ cfg, agentId: sessionAgentId });
  const subagentModelHint = isSubagentSessionKey(storeKey)
    ? resolveSubagentConfiguredModelSelection({ cfg, agentId: sessionAgentId })
    : undefined;

  const existing = store[storeKey];
  // Create only. Checked here, inside the caller's store lock, so two patches
  // racing for one key cannot both create it, and a key naming a session that
  // already exists leaves that session exactly as it was.
  if (patch.failIfExists === true && existing) {
    return { ok: false, error: sessionExistsRefusal(storeKey) };
  }
  // An agent's write changes a session that exists: naming a key never makes
  // one. The one exception is the create-only patch a spawn makes its child
  // with, which makes exactly the row it names.
  if (patch.initiatedBy === "agent" && !existing && patch.failIfExists !== true) {
    return invalid(`session not found: ${storeKey}`);
  }
  const next: SessionEntry = existing
    ? {
        ...existing,
        updatedAt: Math.max(existing.updatedAt ?? 0, now),
      }
    : {
        sessionId: randomUUID(),
        playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
        updatedAt: now,
      };
  // Set when a requested model switch was refused by the context-fit guard;
  // the switch is skipped (current model kept) and this is surfaced on the
  // result so the caller can notify without dropping the turn.
  let modelRefused: SessionPatchModelRefusal | undefined;
  let acceptedModelSelection = false;
  // Auto chooses the model and the effort, so a patch naming either beside it
  // is refused before any arm runs (the Auto arm itself is below the model's).
  if (patch.autoModel === true && (typeof patch.model === "string" || typeof patch.thinkingLevel === "string")) {
    return invalid("autoModel chooses the model and the effort: name neither beside it.");
  }

  if ("spawnedBy" in patch) {
    const raw = patch.spawnedBy;
    if (raw === null) {
      if (existing?.spawnedBy) {
        return invalid("spawnedBy cannot be cleared once set");
      }
    } else if (raw !== undefined) {
      const trimmed = raw.trim();
      if (!trimmed) {
        return invalid("invalid spawnedBy: empty");
      }
      if (!supportsSpawnLineage(storeKey)) {
        return invalid("spawnedBy is only supported for subagent:* or acp:* sessions");
      }
      if (existing?.spawnedBy && existing.spawnedBy !== trimmed) {
        return invalid("spawnedBy cannot be changed once set");
      }
      // The team-chat thread path records parentSessionKey on create and
      // spawnedBy here, later. A place the stamp filled from the first is
      // derived again below from this one, as `leadKeyOf` read it before the
      // place was stored.
      const placeIsTheCreateLink =
        existing !== undefined && leadKeyOf(existing) === leadKeyOf({ parentSessionKey: existing.parentSessionKey });
      if (!existing?.spawnedBy && placeIsTheCreateLink) {
        delete next.reportsTo;
      }
      next.spawnedBy = trimmed;
    }
  }

  if (params.parentSessionKey !== undefined) {
    // The other half of `leadKeyOf`, and immutable for the same reason
    // `spawnedBy` is: a chat cannot change which chat it was created under.
    // No `supportsSpawnLineage` gate -- a dashboard-created child is an
    // ordinary chat key, and gating this is what would keep it out of a team.
    const trimmed = params.parentSessionKey.trim();
    if (trimmed) {
      if (existing?.parentSessionKey && existing.parentSessionKey !== trimmed) {
        return invalid("parentSessionKey cannot be changed once set");
      }
      next.parentSessionKey = trimmed;
    }
  }

  // Forward children index, maintained on the spawner's own record. Appended
  // atomically here because applySessionsPatchToStore runs inside the store
  // lock, so concurrent spawns from the same parent serialise correctly.
  if ("appendChildSessionKey" in patch) {
    const raw = patch.appendChildSessionKey;
    if (raw !== undefined && raw !== null) {
      const trimmed = raw.trim();
      if (trimmed) {
        const existingChildren = Array.isArray(existing?.childSessionKeys)
          ? existing.childSessionKeys.filter((k): k is string => typeof k === "string")
          : [];
        next.childSessionKeys = existingChildren.includes(trimmed) ? existingChildren : [...existingChildren, trimmed];
      }
    }
  }

  if ("spawnedWorkspaceDir" in patch) {
    const raw = patch.spawnedWorkspaceDir;
    if (raw === null) {
      if (existing?.spawnedWorkspaceDir) {
        return invalid("spawnedWorkspaceDir cannot be cleared once set");
      }
    } else if (raw !== undefined) {
      if (!supportsSpawnLineage(storeKey)) {
        return invalid("spawnedWorkspaceDir is only supported for subagent:* or acp:* sessions");
      }
      const trimmed = raw.trim();
      if (!trimmed) {
        return invalid("invalid spawnedWorkspaceDir: empty");
      }
      if (existing?.spawnedWorkspaceDir && existing.spawnedWorkspaceDir !== trimmed) {
        return invalid("spawnedWorkspaceDir cannot be changed once set");
      }
      next.spawnedWorkspaceDir = trimmed;
    }
  }

  // The origin of the turn that started a helper chat (`sessions/message-origin.ts`):
  // set with its parentage, never cleared or changed, and read for every later
  // turn of it. A row an older build stamped with a device denial has its
  // origin already.
  if ("messageOrigin" in patch) {
    const raw = patch.messageOrigin;
    if (raw === null) {
      if (existing?.messageOrigin || existing?.operatorDeviceDenial) {
        return invalid("messageOrigin cannot be cleared once set");
      }
    } else if (raw !== undefined) {
      if (!supportsSpawnLineage(storeKey)) {
        return invalid("messageOrigin is only supported for subagent:* or acp:* sessions");
      }
      if (!isMessageOrigin(raw)) {
        return invalid(`invalid messageOrigin: ${String(raw) || "empty"}`);
      }
      if ((existing?.messageOrigin && existing.messageOrigin !== raw) || existing?.operatorDeviceDenial) {
        return invalid("messageOrigin cannot be changed once set");
      }
      next.messageOrigin = raw;
    }
  }

  // The scheduled jobs the turn that started a helper chat descends from (`sessions/turn-scheduled-jobs.ts`), with their
  // maker stamps: set with its parentage, never cleared or changed, and carried by every later turn of it (the review
  // of lane G, G1). The stamps go only with the ids, and are set only when the ids are first set.
  if ("scheduledJobMakers" in patch && patch.scheduledJobMakers !== undefined && patch.scheduledJobs === undefined) {
    return invalid("scheduledJobMakers is set only with scheduledJobs");
  }
  if ("scheduledJobs" in patch && patch.scheduledJobs !== undefined) {
    if (!supportsSpawnLineage(storeKey)) {
      return invalid("scheduledJobs is only supported for subagent:* or acp:* sessions");
    }
    const jobs = normalizeScheduledJobsCarrier(patch);
    const existingJobs = normalizeScheduledJobs(existing?.scheduledJobs);
    if (existingJobs && JSON.stringify(existingJobs) !== JSON.stringify(jobs.scheduledJobs)) {
      return invalid("scheduledJobs cannot be changed once set");
    }
    if (jobs.scheduledJobs && !existingJobs) {
      next.scheduledJobs = jobs.scheduledJobs;
      if (jobs.scheduledJobMakers) {
        next.scheduledJobMakers = jobs.scheduledJobMakers;
      }
    }
  }

  if ("spawnDepth" in patch) {
    const raw = patch.spawnDepth;
    if (raw === null) {
      if (typeof existing?.spawnDepth === "number") {
        return invalid("spawnDepth cannot be cleared once set");
      }
    } else if (raw !== undefined) {
      if (!supportsSpawnLineage(storeKey)) {
        return invalid("spawnDepth is only supported for subagent:* or acp:* sessions");
      }
      const numeric = raw;
      if (!Number.isInteger(numeric) || numeric < 0) {
        return invalid("invalid spawnDepth (use an integer >= 0)");
      }
      const normalized = numeric;
      if (typeof existing?.spawnDepth === "number" && existing.spawnDepth !== normalized) {
        return invalid("spawnDepth cannot be changed once set");
      }
      next.spawnDepth = normalized;
    }
  }

  if ("rootSessionKey" in patch) {
    // The team a helper chat belongs to, stamped once at spawn. Immutable for
    // the same reason spawnedBy is: a chat cannot change which team it was
    // spawned into, and letting it would silently move a chat between trees
    // in every surface that groups by root.
    const raw = patch.rootSessionKey;
    if (raw === null) {
      if (existing?.rootSessionKey) {
        return invalid("rootSessionKey cannot be cleared once set");
      }
    } else if (raw !== undefined) {
      const trimmed = raw.trim();
      if (trimmed.length < MIN_SESSION_KEY_LENGTH) {
        return invalid("invalid rootSessionKey: empty");
      }
      if (existing?.rootSessionKey && existing.rootSessionKey !== trimmed) {
        return invalid("rootSessionKey cannot be changed once set");
      }
      next.rootSessionKey = trimmed;
    }
  }

  if ("subagentRole" in patch) {
    const raw = patch.subagentRole;
    if (raw === null) {
      if (existing?.subagentRole) {
        return invalid("subagentRole cannot be cleared once set");
      }
    } else if (raw !== undefined) {
      if (!supportsSpawnLineage(storeKey)) {
        return invalid("subagentRole is only supported for subagent:* or acp:* sessions");
      }
      const normalized = normalizeSubagentRole(raw);
      if (!normalized) {
        return invalid('invalid subagentRole (use "orchestrator" or "leaf")');
      }
      if (existing?.subagentRole && existing.subagentRole !== normalized) {
        return invalid("subagentRole cannot be changed once set");
      }
      next.subagentRole = normalized;
    }
  }

  if ("subagentControlScope" in patch) {
    const raw = patch.subagentControlScope;
    if (raw === null) {
      if (existing?.subagentControlScope) {
        return invalid("subagentControlScope cannot be cleared once set");
      }
    } else if (raw !== undefined) {
      if (!supportsSpawnLineage(storeKey)) {
        return invalid("subagentControlScope is only supported for subagent:* or acp:* sessions");
      }
      const normalized = normalizeSubagentControlScope(raw);
      if (!normalized) {
        return invalid('invalid subagentControlScope (use "children" or "none")');
      }
      if (existing?.subagentControlScope && existing.subagentControlScope !== normalized) {
        return invalid("subagentControlScope cannot be changed once set");
      }
      next.subagentControlScope = normalized;
    }
  }

  if ("subagentRoutingScope" in patch) {
    const raw = patch.subagentRoutingScope;
    if (raw === null) {
      if (existing?.subagentRoutingScope) {
        return invalid("subagentRoutingScope cannot be cleared once set");
      }
    } else if (raw !== undefined) {
      if (!supportsSpawnLineage(storeKey)) {
        return invalid("subagentRoutingScope is only supported for subagent:* or acp:* sessions");
      }
      const normalized = raw.trim().toLowerCase();
      if (!normalized || normalized === "agentic" || !isKnownRole(normalized)) {
        return invalid("invalid subagentRoutingScope (use a specialised capability role)");
      }
      if (existing?.subagentRoutingScope && existing.subagentRoutingScope !== normalized) {
        return invalid("subagentRoutingScope cannot be changed once set");
      }
      next.subagentRoutingScope = normalized;
    }
  }

  if ("label" in patch) {
    const raw = patch.label;
    if (raw === null) {
      delete next.label;
    } else if (raw !== undefined) {
      const parsed = parseSessionLabel(raw);
      if (!parsed.ok) {
        return invalid(parsed.error);
      }
      // Indexed when we know which store this is (#735). `isSessionLabelTaken`
      // asks the same question of `idx_sessions_label` -- is any OTHER key
      // holding this label -- without reading a row that does not carry it. The
      // map scan stays for callers that hand over a map and no path.
      if (params.storePath) {
        if (isSessionLabelTaken(params.storePath, parsed.label, storeKey)) {
          const inTrash = trashedLabelHolderNote({
            storePath: params.storePath,
            agentId: sessionAgentId,
            label: parsed.label,
            exceptKey: storeKey,
          });
          return invalid(`label already in use: ${parsed.label}${inTrash ? `. ${inTrash}` : ""}`);
        }
        // Prevent cross-store label collisions from jailed agents: a jailed agent
        // cannot claim a label already held in any other agent store. Unjailed
        // agents keep per-store label uniqueness.
        if (isAgentJailed(sessionAgentId, { sessionKey: storeKey })) {
          const storeConfig = cfg.session?.store;
          const otherStoreTargets =
            storeConfig && !isStorePathTemplate(storeConfig)
              ? []
              : resolveAllAgentSessionStoreTargetsSync(cfg).filter((target) => target.storePath !== params.storePath);
          if (otherStoreTargets.length > 0) {
            const crossStoreHolders = findSessionEntriesByLabel(otherStoreTargets, parsed.label).filter(
              (holder) => holder.sessionKey !== storeKey,
            );
            if (crossStoreHolders.length > 0) {
              return invalid(`label already in use: ${parsed.label}`);
            }
          }
        }
      } else {
        for (const [key, entry] of Object.entries(store)) {
          if (key === storeKey) {
            continue;
          }
          if (entry?.label === parsed.label) {
            return invalid(`label already in use: ${parsed.label}`);
          }
        }
      }
      next.label = parsed.label;
    }
  }

  // What this chat is for, in one sentence, from the agent that spawned it.
  // Clamped rather than refused: a description is a display line, and a spawn
  // must never unwind because a model wrote two sentences.
  if ("description" in patch) {
    const raw = patch.description;
    if (raw === null || raw === "") {
      delete next.description;
    } else if (typeof raw === "string") {
      const description = spawnChatDescription(raw);
      if (description) {
        next.description = description;
      } else {
        delete next.description;
      }
    } else if (raw !== undefined) {
      return invalid("invalid description (use a string or null)");
    }
  }

  // A coding-harness chat's effort is its harness's, written with its model below (sessions-patch-harness-model.ts).
  if ("thinkingLevel" in patch && !existing?.acp) {
    const raw = patch.thinkingLevel;
    if (raw === null) {
      // Clear the override and fall back to model default
      delete next.thinkingLevel;
    } else if (raw !== undefined) {
      const normalized = normalizeThinkLevel(raw);
      if (!normalized) {
        const hintProvider = existing?.providerOverride?.trim() || resolvedDefault?.provider;
        const hintModel = existing?.modelOverride?.trim() || resolvedDefault?.model;
        return invalid(`invalid thinkingLevel (use ${formatThinkingLevels(hintProvider, hintModel, "|")})`);
      }
      next.thinkingLevel = normalized;
    }
  }

  if ("fastMode" in patch) {
    const raw = patch.fastMode;
    if (raw === null) {
      setChatFastMode(next, undefined);
    } else if (raw !== undefined) {
      const normalized = normalizeFastMode(raw);
      if (normalized === undefined) {
        return invalid("invalid fastMode (use true or false)");
      }
      if (!normalized || patch.fastModeCostShown === true) {
        setChatFastMode(next, normalized, params.pickedAt);
      } else if (next.fastMode === undefined) {
        // "On" from a sender that never showed the cost (a page left open from before it did): saved without the mark,
        // so it doesn't count and that page is told the switch is off. A switch already saved stays as it is.
        next.fastMode = true;
        delete next.fastModeCostShown;
      }
    }
  }

  if ("verboseLevel" in patch) {
    const raw = patch.verboseLevel;
    const parsed = parseVerboseOverride(raw);
    if (!parsed.ok) {
      return invalid(parsed.error);
    }
    applyVerboseOverride(next, parsed.value);
  }

  if ("reasoningLevel" in patch) {
    const raw = patch.reasoningLevel;
    if (raw === null) {
      delete next.reasoningLevel;
    } else if (raw !== undefined) {
      const normalized = normalizeReasoningLevel(raw);
      if (!normalized) {
        return invalid('invalid reasoningLevel (use "on"|"off"|"stream")');
      }
      // Persist "off" explicitly so that resolveDefaultReasoningLevel()
      // does not re-enable reasoning for capable models (#24406).
      next.reasoningLevel = normalized;
    }
  }

  if ("responseUsage" in patch) {
    const raw = patch.responseUsage;
    if (raw === null) {
      delete next.responseUsage;
    } else if (raw !== undefined) {
      const normalized = normalizeUsageDisplay(raw);
      if (!normalized) {
        return invalid('invalid responseUsage (use "off"|"tokens"|"full")');
      }
      if (normalized === "off") {
        delete next.responseUsage;
      } else {
        next.responseUsage = normalized;
      }
    }
  }

  if ("elevatedLevel" in patch) {
    const raw = patch.elevatedLevel;
    if (raw === null) {
      delete next.elevatedLevel;
    } else if (raw !== undefined) {
      const normalized = normalizeElevatedLevel(raw);
      if (!normalized) {
        return invalid('invalid elevatedLevel (use "on"|"off"|"ask"|"full")');
      }
      // Persist "off" explicitly so patches can override defaults.
      next.elevatedLevel = normalized;
    }
  }

  if ("execHost" in patch) {
    const raw = patch.execHost;
    if (raw === null) {
      delete next.execHost;
    } else if (raw !== undefined) {
      const normalized = normalizeExecHost(raw);
      if (!normalized) {
        return invalid('invalid execHost (use "sandbox"|"gateway"|"node")');
      }
      next.execHost = normalized;
    }
  }

  if ("execSecurity" in patch) {
    const raw = patch.execSecurity;
    if (raw === null) {
      delete next.execSecurity;
    } else if (raw !== undefined) {
      const normalized = normalizeExecSecurity(raw);
      if (!normalized) {
        return invalid('invalid execSecurity (use "deny"|"allowlist"|"full")');
      }
      next.execSecurity = normalized;
    }
  }

  if ("execAsk" in patch) {
    const raw = patch.execAsk;
    if (raw === null) {
      delete next.execAsk;
    } else if (raw !== undefined) {
      const normalized = normalizeExecAsk(raw);
      if (!normalized) {
        return invalid('invalid execAsk (use "off"|"on-miss"|"always")');
      }
      next.execAsk = normalized;
    }
  }

  if ("execNode" in patch) {
    const raw = patch.execNode;
    if (raw === null) {
      delete next.execNode;
    } else if (raw !== undefined) {
      const trimmed = raw.trim();
      if (!trimmed) {
        return invalid("invalid execNode: empty");
      }
      next.execNode = trimmed;
    }
  }

  const projectPolicyDeps = (
    proj:
      | { defaultPoolId?: string; allowedPools?: readonly string[]; allowedPoolsUnreadable?: true }
      | null
      | undefined,
    unreadable = false,
  ) => ({
    readProjectPoolPolicyStrict: () =>
      unreadable || proj?.allowedPoolsUnreadable
        ? { status: "unavailable" as const, error: "the chat's project or its account pools could not be read" }
        : proj
          ? {
              status: "present" as const,
              ...(proj.defaultPoolId?.trim() ? { defaultPoolId: proj.defaultPoolId.trim() } : {}),
              ...(proj.allowedPools ? { allowedPools: [...proj.allowedPools] } : {}),
            }
          : { status: "absent" as const },
  });
  const readSessionProject = (key: string) => {
    try {
      const projectId = getSessionProjectId(key)?.trim();
      return {
        projectId: projectId || undefined,
        project: projectId ? getProject(projectId) : null,
        unreadable: false,
      };
    } catch {
      return { projectId: undefined, project: null, unreadable: true };
    }
  };

  // A coding-harness chat's model is its harness's, checked against the chat's own list and handed to its session
  // (sessions-patch-harness-model.ts); the routing arms below are for chats Arc itself runs.
  const harnessModelNamed = "model" in patch && patch.model !== undefined;
  const harnessEffortNamed = Boolean(existing?.acp) && "thinkingLevel" in patch && patch.thinkingLevel !== undefined;
  const harnessModel =
    harnessModelNamed || harnessEffortNamed
      ? await applyHarnessChatModelPatch({
          cfg,
          sessionKey: storeKey,
          existing,
          next,
          ...(harnessModelNamed ? { model: typeof patch.model === "string" ? patch.model.trim() : null } : {}),
          ...(harnessEffortNamed
            ? { effort: typeof patch.thinkingLevel === "string" ? patch.thinkingLevel.trim() : null }
            : {}),
          ...(patch.initiatedBy ? { initiatedBy: patch.initiatedBy } : {}),
        })
      : ({ kind: "not-harness" } as const);
  if (harnessModel.kind === "refused") {
    return invalid(harnessModel.message);
  }
  if (harnessModel.kind === "pin-refused") {
    // Refuses but answers, as the ordinary arm's not-routable refusal does: the row keeps its model.
    modelRefused = harnessModel.refusal;
  } else if (harnessModel.kind === "applied") {
    acceptedModelSelection = harnessModel.modelChanged;
  } else if ("model" in patch) {
    const raw = patch.model;
    if (raw === null) {
      applyModelOverrideToSessionEntry({
        entry: next,
        // Back to the route's default; with none (no provider connected) the
        // pin is cleared all the same.
        selection: resolvedDefault
          ? {
              provider: resolvedDefault.provider,
              model: resolvedDefault.model,
              isDefault: true,
            }
          : { isDefault: true },
        ...(patch.initiatedBy ? { initiatedBy: patch.initiatedBy } : {}),
      });
      acceptedModelSelection = true;
    } else if (raw !== undefined) {
      const trimmed = raw.trim();
      if (!trimmed) {
        return invalid("invalid model: empty");
      }
      if (!params.loadGatewayModelCatalog) {
        return {
          ok: false,
          error: errorShape(ErrorCodes.UNAVAILABLE, "model catalog unavailable"),
        };
      }
      const catalog = await params.loadGatewayModelCatalog();
      const resolved = resolveAllowedModelRef({
        cfg,
        catalog,
        raw: trimmed,
        defaultProvider: resolvedDefault?.provider,
        defaultModel: subagentModelHint ?? resolvedDefault?.model,
      });
      if ("error" in resolved) {
        return invalid(resolved.error);
      }
      const resolvedModelSplit = splitTrailingAuthProfile(resolved.ref.model);
      if (resolvedModelSplit.profile) {
        resolved.ref = { ...resolved.ref, model: resolvedModelSplit.model };
        resolved.key = `${resolved.ref.provider}/${resolvedModelSplit.model}`;
      }
      // An account named with the model (`model@account`, directly or through an
      // alias) is the session's account, chosen on purpose: written as the user's,
      // so the placer never replaces it. One that is not an account of the
      // model's provider is refused.
      const namedAccount = splitTrailingAuthProfile(trimmed).profile ?? resolvedModelSplit.profile;
      if (namedAccount) {
        const namedCred = ensureAuthProfileStore().profiles[namedAccount];
        const namedProvider = namedCred?.provider;
        if (
          !namedProvider ||
          normalizeProviderIdForAuth(namedProvider) !== normalizeProviderIdForAuth(resolved.ref.provider)
        ) {
          return invalid(`unknown account: ${namedAccount}`);
        }
        if (
          !virtualAccountServesModel(namedCred, resolved.ref.model) ||
          // A per-key router's account serves only what its own key lists.
          accountListsModel(namedAccount, resolved.ref.model) === false
        ) {
          return invalid(
            `account "${namedAccount}" does not serve model "${resolved.ref.provider}/${resolved.ref.model}"`,
          );
        }
      }
      // A CONCRETE pick pins, even when it happens to equal the resolved
      // default ({90d} ruling under the family doctrine, 2026-08-20): the
      // default is a derivation that moves underneath the session -- a chain
      // edit, an ignore, a provider flip -- and the operator's explicit choice
      // must survive that movement. Only the explicit default/clear path
      // (model: null, handled above) means "follow the chain". Before this,
      // picking the model that was currently the default stored nothing, and
      // the next chain move silently took the session elsewhere.
      const isDefault = false;
      const candidateCatalogEntry = catalog.find(
        (entry) => entry.provider === resolved.ref.provider && entry.id === resolved.ref.model,
      );
      const authStoreForModelCheck = (() => {
        try {
          return ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
        } catch {
          return undefined;
        }
      })();
      const availabilityPoolId = (() => {
        if ("poolId" in patch && typeof patch.poolId === "string" && patch.poolId.trim()) {
          try {
            return normalizeAccountPoolId(patch.poolId);
          } catch {
            return undefined;
          }
        }
        if ("poolId" in patch && patch.poolId === null) {
          try {
            const { projectId, project, unreadable } = readSessionProject(storeKey);
            return payingPoolIdOf(
              resolveActivePoolForContext(
                { agentId: sessionAgentId, projectId },
                projectPolicyDeps(project, unreadable),
              ),
            );
          } catch {
            return undefined;
          }
        }
        if (next.poolId?.trim()) {
          return next.poolId.trim().toLowerCase();
        }
        try {
          const { projectId, project, unreadable } = readSessionProject(storeKey);
          return payingPoolIdOf(
            resolveActivePoolForContext({ agentId: sessionAgentId, projectId }, projectPolicyDeps(project, unreadable)),
          );
        } catch {
          return undefined;
        }
      })();
      const availabilityVerdict = evaluateAvailability(
        {
          kind: "chat",
          modelRef: { provider: resolved.ref.provider, model: resolved.ref.model },
          ...(namedAccount ? { profileId: namedAccount } : {}),
          ...(availabilityPoolId ? { poolId: availabilityPoolId } : {}),
          caller: patch.initiatedBy === "agent" ? "agent" : "operator",
          now,
        },
        {
          ...(authStoreForModelCheck ? { store: authStoreForModelCheck } : {}),
          ...(candidateCatalogEntry?.name ? { modelLabel: candidateCatalogEntry.name } : {}),
        },
      );
      if (!isDefault) {
        const pinRefusal = resolveModelPinRefusal({
          provider: resolved.ref.provider,
          model: resolved.ref.model,
        });
        if (pinRefusal) {
          modelRefused = {
            ...pinRefusal,
            reason: availabilityVerdict.reason,
            canBill: availabilityVerdict.canBill,
          };
        } else if (
          !availabilityVerdict.enabled &&
          (availabilityVerdict.reason === "disabled_provider" ||
            availabilityVerdict.reason === "disabled_model_for_kind" ||
            availabilityVerdict.reason === "disabled_capability_for_pool" ||
            // Off in Arc (T-1206): refused for every caller, the operator's own pick included.
            availabilityVerdict.reason === "not_used_in_arc")
        ) {
          // The refusal is written into the chat, where its agent reads it.
          const explanation = availabilityVerdict.explanation;
          const message = sessionSandboxedOrUnknown({ cfg, sessionKey: storeKey })
            ? explanationWithoutAccountName(availabilityVerdict)
            : explanation;
          modelRefused = {
            kind:
              availabilityVerdict.reason === "disabled_provider"
                ? "PROVIDER_DISABLED"
                : availabilityVerdict.reason === "disabled_capability_for_pool"
                  ? "POOL_CAPABILITY_DISABLED"
                  : availabilityVerdict.reason === "not_used_in_arc"
                    ? "ACCOUNT_NOT_USED_IN_ARC"
                    : "MODEL_DISABLED",
            candidate: resolved.key,
            reason: availabilityVerdict.reason,
            canBill: availabilityVerdict.canBill,
            message,
            ...(message !== explanation ? { operatorMessage: explanation } : {}),
          };
        }
      }
      // A third arm, agent-only: the operator's ruling is that an agent may
      // name any model IN THE CATALOGUE, and one that is not is refused by
      // name rather than pinned and left to die on the session's first model
      // call. `resolveAllowedModelRef` above cannot answer this -- with no
      // allowlist it reports `allowAny` and admits anything well-formed -- and
      // an operator keeps that latitude on purpose (explicit config is trusted
      // ahead of a stale catalogue), so the arm reads `initiatedBy`. Free
      // here: the catalogue is already loaded. Fails open when it is empty.
      if (!modelRefused && patch.initiatedBy === "agent") {
        modelRefused =
          resolveAgentModelCatalogueRefusal({
            catalog,
            provider: resolved.ref.provider,
            model: resolved.ref.model,
          }) ?? undefined;
      }
      // A model this chat's account pool can't run, whoever picks it: the next turn would answer on another model.
      // Before the agent arms below: "not connected" reads the Default Pool only, and asking the operator for a model
      // that can't run in this pool leads nowhere.
      if (!modelRefused) {
        const namedPoolId = availabilityPoolId && typeof patch.poolId === "string" ? availabilityPoolId : undefined;
        // A helper's configured default is written on a row its spawn has just made, which nothing has pinned or run yet.
        const helperDefault =
          subagentModelHint !== undefined &&
          trimmed === subagentModelHint &&
          Boolean(existing?.spawnedBy) &&
          !existing?.modelOverride &&
          !existing?.model;
        modelRefused = resolveModelPoolRefusal({
          cfg,
          entry: next,
          sessionKey: storeKey,
          store: authStoreForModelCheck,
          // A pool named in this same patch is judged as the chat's own; whether it may be set is decided below.
          pool: namedPoolId
            ? resolveActivePoolForContext({ resolvedPool: { poolId: namedPoolId, source: "session_explicit" } })
            : resolvePoolOfSessionRow({
                entry: patch.poolId === null ? { ...next, poolId: undefined } : next,
                sessionKey: storeKey,
                agentId: sessionAgentId,
                ...(params.projectId ? { projectId: params.projectId } : {}),
              }),
          pick: {
            provider: resolved.ref.provider,
            model: resolved.ref.model,
            ...(namedAccount ? { profileId: namedAccount } : {}),
            ...(patch.initiatedBy === "agent" ? { initiatedBy: "agent" as const } : {}),
          },
          // A model an agent named is its pick, at a start too.
          startsChat: patch.initiatedBy !== "agent" && (!existing || params.newChat === true || helperDefault),
        });
      }
      // A catalogue row of a provider nobody has connected: the pin would be
      // written and every run after it would answer on the chain instead.
      // Agent-only, like the catalogue arm above; the shared store is the one
      // every agent's profile file links to.
      if (!modelRefused && patch.initiatedBy === "agent") {
        modelRefused =
          resolveAgentProviderConnectedRefusal({
            cfg,
            store: authStoreForModelCheck ?? ensureAuthProfileStore(),
            provider: resolved.ref.provider,
            model: resolved.ref.model,
          }) ?? undefined;
      }
      // The fifth arm, agent-only: a model the operator keeps out of automatic
      // use is the operator's to allow an agent to pin, for itself or for what
      // it starts (agents/model-pin-approval.ts). The operator's own pin, from
      // the picker or /model, never meets this arm, and nor does one call that
      // merely names a model.
      if (!modelRefused && patch.initiatedBy === "agent") {
        const agentRefusal = resolveAgentNotRoutablePinRefusal({
          provider: resolved.ref.provider,
          model: resolved.ref.model,
          ...(namedAccount ? { profileId: namedAccount } : {}),
        });
        if (agentRefusal) {
          modelRefused = {
            ...agentRefusal,
            reason: agentRefusal.reason ?? availabilityVerdict.reason,
            canBill: agentRefusal.canBill ?? availabilityVerdict.canBill,
          };
        }
      }
      // Context-fit guard (same policy as the inline /model directive path):
      // when an existing conversation no longer fits a candidate model, SKIP
      // the switch and keep the current model rather than hard-failing. A hard
      // error here dropped the whole agent turn on the sessionOverrides path
      // and was inconsistent with /model (which refuses-but-answers). The
      // refusal is returned on the result so the caller can surface a notice;
      // the turn still runs on the current model.
      if (existing && !modelRefused) {
        const candidateEntry = catalog.find(
          (entry) => entry.provider === resolved.ref.provider && entry.id === resolved.ref.model,
        );
        const currentProvider =
          existing.modelProvider?.trim() || existing.providerOverride?.trim() || resolvedDefault?.provider;
        const currentModel =
          existing.model?.trim() || existing.modelOverride?.trim() || subagentModelHint || resolvedDefault?.model;
        const currentEntry = catalog.find((entry) => entry.provider === currentProvider && entry.id === currentModel);
        const fit = assertSessionFitsCandidateModel({
          entry: existing,
          candidateProvider: resolved.ref.provider,
          candidateModel: resolved.ref.model,
          candidateContextWindow: candidateEntry?.contextWindow,
          currentContextWindow: currentEntry?.contextWindow,
        });
        if (!fit.ok) {
          modelRefused = fit.refusal;
        }
      }
      // A model whose every eligible account in this pool (or the named account)
      // is cooling: refuse an agent's pin up front with the reset time instead of
      // accepting a start that fails on its first model call. Placed
      // before spending a one-shot not-routable pin grant so refusing a cooling
      // model never burns the operator's approval. A named account that is
      // cooling refuses nothing while another account may take its turns: the
      // pin stays on the named one, and the chat says who serves meanwhile.
      if (!modelRefused && patch.initiatedBy === "agent") {
        const cooling =
          resolveAgentModelCooldownRefusal({
            candidate: resolved.key,
            verdict: availabilityVerdict,
            now,
          }) ?? undefined;
        const origin = originOfSessionRow(storeKey, next);
        const servedByAnother =
          cooling !== undefined &&
          namedAccount !== undefined &&
          authStoreForModelCheck !== undefined &&
          anotherAccountServesNow({
            cfg,
            store: authStoreForModelCheck,
            namedAccount,
            provider: resolved.ref.provider,
            modelId: resolved.ref.model,
            poolId: availabilityPoolId,
            context: turnUseContext({
              ...(origin ? { origin } : {}),
              passedOn: true,
              ...(next.scheduledJobs ? { scheduledJobs: next.scheduledJobs } : {}),
            }),
            now,
          });
        modelRefused = servedByAnother ? undefined : cooling;
      }
      // The operator's yes is spent only now that the pin is going to be written,
      // so a refusal above (the fit guard) costs the agent nothing. A grant spent
      // by another pin in between refuses this one.
      if (
        !modelRefused &&
        patch.initiatedBy === "agent" &&
        !spendAgentNotRoutablePinGrant({ provider: resolved.ref.provider, model: resolved.ref.model })
      ) {
        const candidate = `${resolved.ref.provider}/${resolved.ref.model}`;
        modelRefused = {
          kind: "MODEL_NOT_ROUTABLE",
          candidate,
          reason: availabilityVerdict.reason,
          canBill: availabilityVerdict.canBill,
          message: formatNotRoutablePinRefusal(
            candidate,
            "model",
            true,
            false,
            availabilityVerdict.accounts.length > 0 ? availabilityVerdict.canBill : undefined,
          ),
        };
      }
      if (!modelRefused) {
        const selectionBefore = `${next.providerOverride ?? ""}/${next.modelOverride ?? ""}`;
        applyModelOverrideToSessionEntry({
          entry: next,
          selection: {
            provider: resolved.ref.provider,
            model: resolved.ref.model,
            isDefault,
          },
          ...(namedAccount
            ? {
                profileOverride: namedAccount,
                profileOverrideSource: "user" as const,
                // A spawned helper's inherited account binds exactly as the user's; only the label says who chose it.
                ...(patch.accountPinSource === "spawn" && next.spawnedBy ? { profileOverrideSpawned: true } : {}),
              }
            : {}),
          ...(patch.initiatedBy ? { initiatedBy: patch.initiatedBy } : {}),
        });
        acceptedModelSelection = true;
        // A swap to a different model drops the chat's own thinking level, so
        // the new model runs at its routing entry's level or its defaults
        // (operator ruling O3, 2026-09-04: "the effort level follows the
        // default"). A patch that names a level alongside the model keeps
        // that level; a patch naming the model the chat is already on
        // changes nothing about effort.
        const selectionAfter = `${next.providerOverride ?? ""}/${next.modelOverride ?? ""}`;
        if (selectionAfter !== selectionBefore && !("thinkingLevel" in patch) && next.thinkingLevel !== undefined) {
          delete next.thinkingLevel;
        }
      }
    }
  }

  if (acceptedModelSelection) {
    // A model chosen since, routing's own included, ends a start on Auto that no turn has used yet.
    delete next.autoModelPending;
    delete next.autoModelStartedByAgent;
  }

  // `poolInheritedFromOperator` is internal runtime provenance stamped only server-side from
  // a live operator-approved covering parent row; no caller may set or clear it directly.
  if (
    "poolInheritedFromOperator" in patch &&
    (patch as Record<string, unknown>).poolInheritedFromOperator !== undefined
  ) {
    return invalid("poolInheritedFromOperator cannot be set or cleared directly");
  }
  // `resolvedPool` is an internal turn-scoped carrier; never accepted from outside input or persisted.
  if ("resolvedPool" in patch && (patch as Record<string, unknown>).resolvedPool !== undefined) {
    return invalid("resolvedPool cannot be set directly");
  }

  // Account pool binding on the session/task (`null` clears back to agent/project/default inheritance).
  let pendingSpawnGrant: { parentKey: string; poolId: string; projectId?: string; coversChildren: boolean } | undefined;
  if ("poolId" in patch) {
    const rawPool = patch.poolId;
    if (rawPool === null) {
      if (patch.initiatedBy === "agent") {
        const { projectId, project, unreadable: projectUnreadable } = readSessionProject(storeKey);
        if (projectUnreadable) {
          return invalid(
            "cross_payer_confirmation_required: could not read this session's project to verify clearing its account pool; refusing cross-payer change",
          );
        }
        const fallback = resolveActivePoolForContext(
          { agentId: sessionAgentId, projectId },
          projectPolicyDeps(project),
        );
        if (fallback.storeUnavailableFenced) {
          return invalid(
            "cross_payer_confirmation_required: could not read the account pools to verify clearing this session's account pool; refusing cross-payer change. Open the project, choose its pools again under Account pools and save",
          );
        }
        const fallbackPool =
          fallback.pool ??
          (fallback.poolId === DEFAULT_ACCOUNT_POOL_ID
            ? { id: DEFAULT_ACCOUNT_POOL_ID, name: DEFAULT_ACCOUNT_POOL_NAME, isDefault: true }
            : { id: fallback.poolId, name: fallback.poolId, isDefault: false });
        const access = checkCrossPayerPoolAccess({ requestedPool: fallbackPool, project });
        if (!access.allowed) {
          return invalid(
            `cross_payer_confirmation_required: clearing this session's pool would fall back to "${access.requestedPoolName}" (${access.payerSummary}), which is outside this project's allowed pools (${access.allowedPools.join(", ")}); request operator confirmation before switching payers`,
          );
        }
      }
      delete next.poolId;
      delete next.poolAssignedBy;
      delete next.poolInheritedFromOperator;
      delete next.poolInheritedAt;
      delete next.poolCoversChildren;
    } else if (rawPool !== undefined) {
      let normalizedPoolId: string;
      try {
        normalizedPoolId = normalizeAccountPoolId(rawPool);
      } catch {
        return invalid("invalid poolId");
      }
      const requestedAssignedBy =
        "poolAssignedBy" in patch && patch.poolAssignedBy !== null && patch.poolAssignedBy !== undefined
          ? patch.poolAssignedBy
          : undefined;
      // An agent-initiated patch (`initiatedBy: "agent"`) can never claim `"operator"` authority,
      // and may only stamp `"inherited"` on a newly created child when the claimed pool matches
      // what its parent session actually propagates (`resolveInheritedPoolIdForChild`).
      const parentKey = leadKeyOf(next);
      const patchedSpawnedBy =
        typeof patch.spawnedBy === "string" && patch.spawnedBy.trim().length > 0 ? patch.spawnedBy.trim() : undefined;
      // Newly created child rows reach `sessions.patch` in two shapes:
      // 1. Create-by-patch (`!existing`, e.g. `acp-spawn`), where `spawnedBy` and `poolId` ride the creating patch.
      // 2. Create-then-patch (`createTeamChatSession` after `sessions.create`, `subagent-spawn` lineage patch after
      //    initial row creation), where `existing` is a newly created, unparented (`!existing.spawnedBy`), non-ACP,
      //    unpooled, never-run row receiving its initial `spawnedBy`, either matching the `parentSessionKey` stamped
      //    at `sessions.create` time or carrying `spawnDepth >= 1` on a `subagent:*` row created by `subagent-spawn`.
      //    Top-level/running `acp:*` rows, unparented/reset rows, mismatched `reportsTo`, and already-parented,
      //    already-pooled, or already-run sessions can never spoof `"inherited"`.
      const isInitialSpawnedByAttach =
        existing !== undefined &&
        patchedSpawnedBy !== undefined &&
        !existing.acp &&
        !existing.poolId &&
        !existing.poolAssignedBy &&
        !existing.sessionFile &&
        !existing.totalTokens &&
        !existing.inputTokens &&
        !existing.outputTokens &&
        // `sessions.create` stores the parent's canonical key; a phone call's chat starts helpers under its bare one.
        [patchedSpawnedBy, resolveSessionStoreKey({ cfg, sessionKey: patchedSpawnedBy })].some((parent) =>
          isInitialSpawnAttachLineage({
            existing,
            patchedSpawnedBy: parent,
            allowSubagentDepthWithoutParent: isSubagentSessionKey(storeKey),
          }),
        );
      const isNewChildWithParentage = (!existing || isInitialSpawnedByAttach) && Boolean(parentKey);
      let verifiedInherited = false;
      let verifiedInheritedFromOperator = false;
      if (requestedAssignedBy === "inherited" && isNewChildWithParentage && parentKey) {
        const parentEntry = starterPoolRow({
          sessionKey: parentKey,
          row: readAncestorEntryForArcCompaction({ cfg, store, sessionKey: parentKey }),
        });
        // A coding-harness child reads its parent's stored mark only, as before the parent-chain proof.
        const parentFromOperator = isAcpSessionKey(storeKey)
          ? rowPoolMarkStored(parentEntry)
          : rowPoolInheritedFromOperator(parentEntry);
        const parentParsed = parseAgentSessionKey(parentKey);
        const parentAgentId = normalizeAgentId(parentParsed?.agentId ?? resolveDefaultAgentId(cfg));
        const parentProjectRead = readSessionProject(parentKey);
        const childProjectRead = readSessionProject(storeKey);
        const expectedInherited = resolveInheritedPoolIdForChild(
          {
            parentSessionPoolId: parentEntry?.poolId,
            parentSessionPoolAssignedBy: parentEntry?.poolAssignedBy,
            parentSessionPoolInheritedFromOperator: parentFromOperator ? (true as const) : undefined,
            parentSessionPoolCoversChildren: parentEntry?.poolCoversChildren,
            parentAgentId,
            parentProjectId: parentProjectRead.projectId,
            childProjectId: childProjectRead.projectId ?? DEFAULT_PROJECT_ID,
            parentProjectUnreadable: parentProjectRead.unreadable,
            childProjectUnreadable: childProjectRead.unreadable,
          },
          projectPolicyDeps(parentProjectRead.project),
        );
        verifiedInherited = expectedInherited !== undefined && expectedInherited === normalizedPoolId;
        verifiedInheritedFromOperator =
          verifiedInherited &&
          isChildCoveredByParentOperatorPool({
            poolId: normalizedPoolId,
            parentSessionPoolId: parentEntry?.poolId,
            parentSessionPoolAssignedBy: parentEntry?.poolAssignedBy,
            parentSessionPoolInheritedFromOperator: parentFromOperator ? (true as const) : undefined,
            parentSessionPoolCoversChildren: parentEntry?.poolCoversChildren,
            parentProjectId: parentProjectRead.projectId,
            childProjectId: childProjectRead.projectId,
            parentProjectUnreadable: parentProjectRead.unreadable,
            childProjectUnreadable: childProjectRead.unreadable,
          });
      }
      let assignedBy: "operator" | "agent" | "inherited" =
        patch.initiatedBy === "agent"
          ? verifiedInherited
            ? "inherited"
            : "agent"
          : (requestedAssignedBy ?? "operator");
      // Defense-in-depth cross-payer guard: an agent-initiated session patch may only pick a pool
      // inside its project's allowedPools (or "default" when unset). Crossing outside requires an
      // operator confirmation card (`pool-assign`), applied either with `poolAssignedBy: "operator"`
      // or via a one-shot, time-bounded spawn grant (`routing_pool_spawn_grants`) redeemed on the
      // newly created child row alone (leaving the parent session unchanged).
      if (assignedBy === "agent") {
        const targetPool =
          normalizedPoolId === DEFAULT_ACCOUNT_POOL_ID
            ? (readAccountPool(DEFAULT_ACCOUNT_POOL_ID) ?? {
                id: DEFAULT_ACCOUNT_POOL_ID,
                name: DEFAULT_ACCOUNT_POOL_NAME,
                isDefault: true,
              })
            : readAccountPool(normalizedPoolId);
        if (!targetPool) {
          return invalid(`account pool "${normalizedPoolId}" does not exist`);
        }
        const { project, unreadable: childProjectUnreadable } = readSessionProject(storeKey);
        if (childProjectUnreadable) {
          return invalid(
            `cross_payer_confirmation_required: could not read this session's project to verify account pool "${targetPool.name}"; refusing cross-payer change`,
          );
        }
        const access = checkCrossPayerPoolAccess({ requestedPool: targetPool, project });
        if (!access.allowed) {
          const spawnGrant =
            isNewChildWithParentage && parentKey
              ? readPoolSpawnGrant(parentKey, normalizedPoolId, access.projectId, now)
              : undefined;
          if (!spawnGrant || !parentKey) {
            return invalid(
              `cross_payer_confirmation_required: account pool "${access.requestedPoolName}" (${access.payerSummary}) is outside this project's allowed pools (${access.allowedPools.join(", ")}); request operator confirmation before switching payers`,
            );
          }
          pendingSpawnGrant = {
            parentKey,
            poolId: normalizedPoolId,
            ...(access.projectId ? { projectId: access.projectId } : {}),
            coversChildren: spawnGrant.coversChildren,
          };
          assignedBy = "operator";
        }
      }
      next.poolId = normalizedPoolId;
      next.poolAssignedBy = assignedBy;
      // When this build wrote the inherited pool: such a row was made after the
      // operator-cover mark existed, whatever its key's catalogue row says
      // (a key reused after its old chat was deleted keeps that row's createdAt).
      if (assignedBy === "inherited") {
        next.poolInheritedAt = now;
      } else {
        delete next.poolInheritedAt;
      }
      if (assignedBy === "inherited" && verifiedInheritedFromOperator) {
        next.poolInheritedFromOperator = true;
      } else {
        delete next.poolInheritedFromOperator;
      }
      if (pendingSpawnGrant) {
        next.poolCoversChildren = pendingSpawnGrant.coversChildren;
      } else if (patch.initiatedBy === "agent") {
        delete next.poolCoversChildren;
      } else if ("poolCoversChildren" in patch) {
        if (patch.poolCoversChildren === null) {
          delete next.poolCoversChildren;
        } else if (typeof patch.poolCoversChildren === "boolean") {
          next.poolCoversChildren = patch.poolCoversChildren;
        }
      }
    }
  } else if ("poolAssignedBy" in patch) {
    if (patch.initiatedBy === "agent") {
      return invalid("agents cannot change poolAssignedBy directly");
    }
    delete next.poolInheritedFromOperator;
    delete next.poolInheritedAt;
    if (patch.poolAssignedBy === null) {
      delete next.poolAssignedBy;
    } else if (patch.poolAssignedBy !== undefined && next.poolId) {
      next.poolAssignedBy = patch.poolAssignedBy;
    }
  } else if ("poolCoversChildren" in patch) {
    if (patch.initiatedBy === "agent") {
      return invalid("agents cannot change poolCoversChildren directly");
    }
    if (patch.poolCoversChildren === null) {
      delete next.poolCoversChildren;
    } else if (typeof patch.poolCoversChildren === "boolean" && next.poolId) {
      next.poolCoversChildren = patch.poolCoversChildren;
    }
  }

  // Auto for a chat that has not chosen: its next turn asks the decision
  // model for its model and effort and pins the answer (commands/agent.ts).
  // The spawns start their chats on Auto through here, so the refusals live
  // here once (a model or effort named beside it is refused before any arm).
  if (patch.autoModel === true) {
    if (next.modelOverride) {
      const pinned = `${next.providerOverride ? `${next.providerOverride}/` : ""}${next.modelOverride}`;
      return invalid(`this chat is pinned to ${pinned}; Auto chooses only for a chat with no pinned model.`);
    }
    const {
      projectId: autoProjectId,
      project: autoProject,
      unreadable: autoProjectUnreadable,
    } = readSessionProject(storeKey);
    const resolvedAutoPool = resolveActivePoolForContext(
      {
        ...sessionRowPoolInput(next),
        agentId: sessionAgentId,
        ...(autoProjectId ? { projectId: autoProjectId } : {}),
      },
      projectPolicyDeps(autoProject, autoProjectUnreadable),
    );
    const unavailable = autoModelUnavailable({
      cfg,
      agentId: sessionAgentId,
      resolvedPool: {
        poolId: resolvedAutoPool.poolId,
        source: resolvedAutoPool.source,
        ...(resolvedAutoPool.storeUnavailableFenced ? { storeUnavailableFenced: true } : {}),
      },
      ...(autoProjectId ? { projectId: autoProjectId } : {}),
    });
    if (unavailable) {
      return invalid(unavailable);
    }
    next.autoModelPending = true;
    // Only the agents' starts come through here; the operator's picker starts a chat on Auto through the agent RPC.
    next.autoModelStartedByAgent = true;
  }

  // Reconcile the thinking level against the effective model's catalogue effort
  // spec. Clamp-and-notice is the platform policy (operator decision
  // 2026-07-05): out-of-spec levels snap to the nearest supported one, for
  // explicit patches too. Only run this when the patch actually TOUCHED the
  // thinking level or the model — otherwise an unrelated patch (label rename,
  // fastMode, sendPolicy) would silently rewrite a pre-existing out-of-spec
  // level and emit a spurious "Thinking level set to X" agent event the user
  // never asked for. A model switch is included because it can make the
  // inherited level out-of-spec.
  const patchTouchesEffort = "thinkingLevel" in patch || "model" in patch;
  if (next.thinkingLevel && patchTouchesEffort && !next.acp) {
    const effectiveProvider = next.providerOverride ?? resolvedDefault?.provider;
    const effectiveModel = next.modelOverride ?? resolvedDefault?.model;
    const reconciled = reconcileThinkLevel({
      level: next.thinkingLevel as ThinkLevel,
      provider: effectiveProvider,
      model: effectiveModel,
      cfg,
    });
    if (reconciled.changed) {
      if (patch.rejectUnsupportedThinkingLevel === true && "thinkingLevel" in patch) {
        return invalid(
          `thinkingLevel ${String(patch.thinkingLevel)} is not supported by ${effectiveModel ? `${effectiveProvider ? `${effectiveProvider}/` : ""}${effectiveModel}` : "a chat with no model"} ` +
            `(use ${reconciled.allowed.join("|")})`,
        );
      }
      next.thinkingLevel = reconciled.level;
    }
  }

  if ("sendPolicy" in patch) {
    const raw = patch.sendPolicy;
    if (raw === null) {
      delete next.sendPolicy;
    } else if (raw !== undefined) {
      const normalized = normalizeSendPolicy(raw);
      if (!normalized) {
        return invalid('invalid sendPolicy (use "allow"|"deny")');
      }
      next.sendPolicy = normalized;
    }
  }

  // The provider-copy capture, session-scoped and off by default. Stored only
  // when true: `false` and `null` both mean "not capturing", and leaving the
  // field out of the entry keeps the off path a plain absence.
  if ("captureModelCopy" in patch) {
    const raw = patch.captureModelCopy;
    if (raw === null || raw === false) {
      delete next.captureModelCopy;
    } else if (raw === true) {
      next.captureModelCopy = true;
    }
  }

  // The session's compaction settings, the one writer of them: the UI calls it
  // for the operator and the agent's tool as the agent. Type and range only; a
  // combination that cannot work is clamped where it is used, never refused
  // (agents/compaction-settings.ts, compaction-boundaries.ts).
  if ("compaction" in patch && patch.compaction !== undefined) {
    const applied = applyCompactionSettingsPatch(next.compaction, patch.compaction);
    if (!applied.ok) {
      return invalid(applied.error);
    }
    if (applied.settings) {
      next.compaction = applied.settings;
    } else {
      delete next.compaction;
    }
  }

  // The chat's own display of its messages between agents, over the
  // operator's value for every chat. `null` goes back to following that value.
  if ("teamChatDisplay" in patch) {
    const raw = patch.teamChatDisplay;
    if (raw === null) {
      delete next.teamChatDisplay;
    } else if (raw !== undefined) {
      if (!isTeamChatDisplayMode(raw)) {
        return invalid(`invalid teamChatDisplay (use ${TEAM_CHAT_DISPLAY_MODES.map((mode) => `"${mode}"`).join("|")})`);
      }
      next.teamChatDisplay = raw;
    }
  }

  if ("groupActivation" in patch) {
    const raw = patch.groupActivation;
    if (raw === null) {
      delete next.groupActivation;
    } else if (raw !== undefined) {
      const normalized = normalizeGroupActivation(raw);
      if (!normalized) {
        return invalid('invalid groupActivation (use "mention"|"always")');
      }
      next.groupActivation = normalized;
    }
  }

  // Atomically spend any cross-payer spawn grant only once every validation in
  // this patch has passed, so a refused patch never wastes the operator's yes
  // and concurrent spawns cannot double-spend a one-shot grant.
  if (pendingSpawnGrant) {
    const redeemed = redeemPoolSpawnGrant(
      pendingSpawnGrant.parentKey,
      pendingSpawnGrant.poolId,
      pendingSpawnGrant.projectId,
      now,
    );
    if (!redeemed) {
      return invalid(
        `cross_payer_confirmation_required: operator approval for account pool "${pendingSpawnGrant.poolId}" has already been used or expired; request operator confirmation again`,
      );
    }
    next.poolCoversChildren = redeemed.coversChildren;
  }

  // Fast mode turned on together with a model that was refused was meant for that model. The chat keeps its own.
  if (modelRefused && patch.fastMode === true) {
    next.fastMode = existing?.fastMode;
    next.fastModeCostShown = existing?.fastModeCostShown;
    next.fastModeFor = existing?.fastModeFor;
  }

  // Settings delta for observers (agent-facing system events, divider records,
  // sessions.changed payloads). Only computed against a PRE-EXISTING entry:
  // a brand-new session's initial settings are its starting state, not a
  // change anyone needs announced.
  const changes = existing ? diffSessionSettings(existing, next) : undefined;

  // Voice starts by temporarily bypassing any model already selected on the
  // chat. An accepted model patch after that lifecycle boundary hands control
  // back to the session for subsequent spoken turns. This intentionally runs
  // even when the selected model equals the stored value: re-selecting it is
  // still an explicit mid-call takeover. Invalid and context-fit-refused
  // patches return without changing the routing lifecycle.
  if (acceptedModelSelection) {
    noteVoiceRoutingModelSelection(storeKey);
  }

  // The ONE derivation, for every path that leaves a lead on this row.
  //
  // Last, so it sees whatever this patch set: `spawnedBy` from a subagent or
  // ACP spawn, `parentSessionKey` from the dashboard and team-chat create, and
  // an explicit `spawnDepth` / `rootSessionKey` from a spawner that already
  // knew them. It fills only what is missing, so an explicit stamp always wins
  // and the immutability rules above are never fought.
  const lineage = stampEntryLineage({ sessionKey: storeKey, entry: next });

  // Every lead, worker and helper started inside an arc gets idle compaction on
  // at 35% by default when its parentage is first recorded (Frank, 26 Nov 2026),
  // unless the caller or operator config sets idle otherwise. Runs after
  // `diffSessionSettings` so initial default stamping never emits a change notice.
  const isInitialParentage =
    (!existing?.spawnedBy && Boolean(next.spawnedBy)) ||
    (!existing && Boolean(params.parentSessionKey) && !supportsSpawnLineage(storeKey));
  const arcDefaultCompaction = resolveArcChildIdleCompactionDefault({
    sessionKey: storeKey,
    entry: next,
    lineage,
    patch,
    cfg,
    isInitialParentage,
    readAncestor: (ancestorKey) => readAncestorEntryForArcCompaction({ cfg, store, sessionKey: ancestorKey }),
  });
  if (arcDefaultCompaction) {
    next.compaction = arcDefaultCompaction;
  }

  const pickEnd = pickedAccountEnd(existing, next);
  store[storeKey] = next;
  return {
    ok: true,
    entry: next,
    changes,
    ...(pickEnd ? { pickEnd } : {}),
    ...(modelRefused ? { modelRefused } : {}),
    ...(lineage ? { lineage } : {}),
  };
}
