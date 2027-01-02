import type { PlayerOneConfig } from "../../config/config.js";
import { mutateSessionStoreEntry, setSessionRuntimeModel, type SessionEntry } from "../../config/sessions.js";
import {
  applyModelOverrideToSessionEntry,
  dropThinkingLevelDisplacedByPromotion,
} from "../../sessions/model-overrides.js";
import { isA2aSessionKeyShape } from "../../sessions/session-key-utils.js";
import { estimateUsageCost, resolveModelCostConfig } from "../../utils/usage-format.js";
import { pinnedAccountExtensionNotConfirmedInstalled } from "../auth-profiles/extension-ready.js";
import { ensureAuthProfileStore, getAuthStoreLoadError } from "../auth-profiles/store.js";
import { setCliSessionId } from "../cli-session.js";
import { resolveContextTokensForModel } from "../context.js";
import { DEFAULT_CONTEXT_TOKENS } from "../defaults.js";
import { isCliProvider } from "../model-selection.js";
import {
  namedUserAccountPinOf,
  pendingRouterDropSessionPin,
  pickedAccountBesideModelOf,
  removedDirectSessionPin,
} from "../routing/removed-account-refusal.js";
import { hasPickedSessionModelPin } from "../session-model-authority.js";
import {
  resolveSessionOwnerAuthority,
  type SessionOwnerAuthoritySource,
  shouldStampSessionOwnerAuthority,
} from "../session-owner-authority.js";
import { deriveSessionTokenUsageSnapshot, hasNonzeroUsage } from "../usage.js";

type RunResult = Awaited<ReturnType<(typeof import("../pi-embedded.js"))["runEmbeddedPiAgent"]>>;

function resolveNonNegativeNumber(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

type SessionSelectionField =
  | "sessionId"
  | "providerOverride"
  | "modelOverride"
  | "authProfileOverride"
  | "authProfileOverrideSource";
type SessionSelectionSnapshot = {
  [Key in SessionSelectionField]: SessionEntry[Key] | undefined;
};

export function captureSessionSelectionSnapshot(entry: SessionEntry | undefined): SessionSelectionSnapshot {
  return {
    sessionId: entry?.sessionId,
    providerOverride: entry?.providerOverride,
    modelOverride: entry?.modelOverride,
    authProfileOverride: entry?.authProfileOverride,
    authProfileOverrideSource: entry?.authProfileOverrideSource,
  };
}

function selectionMatchesSnapshot(entry: SessionEntry, expected: SessionSelectionSnapshot): boolean {
  return (
    entry.sessionId === expected.sessionId &&
    entry.providerOverride === expected.providerOverride &&
    entry.modelOverride === expected.modelOverride &&
    entry.authProfileOverride === expected.authProfileOverride &&
    entry.authProfileOverrideSource === expected.authProfileOverrideSource
  );
}

export async function promoteSessionFallbackModel(params: {
  sessionKey: string;
  storePath: string;
  sessionStore?: Record<string, SessionEntry>;
  agentDir?: string;
  expectedSelection: SessionSelectionSnapshot;
  provider: string;
  model: string;
  /** `provider/model` of the model that failed, recorded on the pin for the chat's chip. */
  failedModel?: string;
  /**
   * True when this turn ran on an inherited model pin (for example a thread or topic
   * following its parent chat's pick with no own `modelOverride`). Leaving the row unpinned
   * keeps the child following its parent instead of detaching it onto a fallback.
   */
  inheritedModelPin?: boolean;
  /**
   * The effort level the operator typed on THIS turn, if any. It is the only
   * level that survives the move -- the rule, and why, live with the override
   * write (`sessions/model-overrides.ts`).
   */
  turnThinkingLevel?: string;
}): Promise<{ promoted: boolean; entry?: SessionEntry }> {
  let promoted = false;
  const persisted = await mutateSessionStoreEntry({
    storePath: params.storePath,
    sessionKey: params.sessionKey,
    mutate: (existing) => {
      if (!existing || !selectionMatchesSnapshot(existing, params.expectedSelection)) {
        // A picker/account change made while the run was in flight is newer
        // operator intent and must win over automatic fallback promotion. A
        // missing or replaced session is a different generation and must not
        // be recreated from the run-start snapshot.
        return existing;
      }
      // The pin is a wish and the run is a fact (#715). A deliberate pick
      // already on the session (or inherited from its parent chat) is intent
      // too, so a failover must not overwrite it. A previously promoted
      // fallback (`modelPromotedFrom`) is not a pick and may move again if it
      // fails durably.
      if (hasPickedSessionModelPin(existing)) {
        return existing;
      }
      // An account picked for the chat is a pick too, whoever chose the model: the fallback answers this turn alone.
      if (pickedAccountBesideModelOf(existing)) {
        return existing;
      }
      if (params.inheritedModelPin && !existing.modelOverride?.trim()) {
        return existing;
      }
      const pinnedAccountId = namedUserAccountPinOf(existing);
      if (pinnedAccountId) {
        try {
          const pinStore = ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false });
          if (
            removedDirectSessionPin(existing, (id) => Boolean(pinStore.profiles[id])) ||
            pendingRouterDropSessionPin(existing, (id) => Boolean(pinStore.profiles[id])) ||
            pinnedAccountExtensionNotConfirmedInstalled(existing, pinStore) ||
            (!pinStore.profiles[pinnedAccountId] &&
              Boolean(getAuthStoreLoadError(params.agentDir) || getAuthStoreLoadError(undefined)))
          ) {
            return existing;
          }
        } catch {
          return existing;
        }
      }
      const next = { ...existing };
      const result = applyModelOverrideToSessionEntry({
        entry: next,
        selection: { provider: params.provider, model: params.model },
        profileOverrideSource: "auto",
      });
      if (!result.updated) {
        return existing;
      }
      // The rule and its whole story live in one place, because two writers
      // promote a fallback into the session's selection.
      dropThinkingLevelDisplacedByPromotion(next, params.turnThinkingLevel);
      // The chip says a fallback chose this model, not the operator (agents/routing/chosen-by.ts).
      if (params.failedModel) {
        next.modelPromotedFrom = params.failedModel;
      }
      promoted = true;
      return next;
    },
  });
  if (params.sessionStore) {
    if (persisted) {
      params.sessionStore[params.sessionKey] = persisted;
    } else {
      delete params.sessionStore[params.sessionKey];
    }
  }
  return { promoted, entry: persisted ?? undefined };
}

/**
 * Mint the session's sticky owner-authority stamp on its own, for an ingress
 * whose turn does not end in `updateSessionStoreAfterAgentRun`.
 *
 * `chat.send` is that ingress. It runs the auto-reply reply pipeline straight
 * into the embedded runner rather than `commands/agent.ts`, so until now the
 * stamp had exactly one writer and exactly one caller, and a tenant owner's
 * own dashboard chat carried no stamp at all. The int-7 probe of mai read the
 * store after two owner turns over `chat.send` -- `oc_cron` loaded and
 * dispatched in both, so the runs unquestionably held owner authority -- and
 * found every post-run field present and `ownerAuthority` absent, so the next
 * platform re-entry had nothing to inherit and the 0.3.208 flip reproduced on
 * the build that shipped its fix (`.local/next-stage/mai-probe-int7.md`,
 * FAIL 1; `planning/oc-cron-owner-only-flip.md`).
 *
 * Same rule as the stamp beside it, and deliberately the same module so the
 * field keeps one owner: sticky-true, never cleared, and never created for a
 * session that does not exist -- a row absent here was deleted or reset while
 * the turn drained, and recreating it would resurrect a session the operator
 * removed. The CALLER owes the authority check: only a turn whose authority
 * came from the connection arm may mint (`shouldStampSessionOwnerAuthority`),
 * which is what keeps a write-scoped client from creating an owner session to
 * come back to.
 *
 * Returns whether this call was the one that wrote it.
 */
export async function stampSessionOwnerAuthority(params: { storePath: string; sessionKey: string }): Promise<boolean> {
  if (isA2aSessionKeyShape(params.sessionKey)) {
    return false;
  }
  let stamped = false;
  await mutateSessionStoreEntry({
    storePath: params.storePath,
    sessionKey: params.sessionKey,
    mutate: (existing) => {
      if (!existing || existing.ownerAuthority === true) {
        return undefined;
      }
      stamped = true;
      return { ...existing, ownerAuthority: true };
    },
  });
  return stamped;
}

/**
 * Pure. Whether a finished run marks its session as the owner's, by the one
 * rule every writer of the mark shares (`shouldStampSessionOwnerAuthority`):
 * only a turn that came from the operator's own connection does. A turn that is
 * the owner's for itself alone (`delegated`, `owner-turn`) leaves the session
 * as it was, and so does one that is the owner's by the session's mark.
 *
 * A run whose caller names no source is one whose caller judged the sender on
 * its own connection and passed the verdict: the operator's local CLI and the
 * startup `BOOT.md` run, the HTTP API on the installation's own credential, a
 * phone call after the spoken PIN, and the owner speaking in a Discord voice
 * channel. That verdict is the resolver's connection fact (`senderIsOwner`), so
 * the resolver names its source. A caller whose turn can be the owner's by any
 * other arm must pass the source the resolver gave it, as the `agent` RPC does.
 */
function runMarksSessionAsOwners(run: {
  senderIsOwner?: boolean;
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
}): boolean {
  if (run.senderIsOwner !== true) {
    return false;
  }
  return shouldStampSessionOwnerAuthority(
    run.ownerAuthoritySource === undefined
      ? resolveSessionOwnerAuthority({ connection: { senderIsOwner: true } })
      : { isOwner: true, source: run.ownerAuthoritySource },
  );
}

export async function updateSessionStoreAfterAgentRun(params: {
  cfg: PlayerOneConfig;
  /** `agents.defaults.contextTokens`: an upper bound, never the window (#573). */
  contextTokensCap?: number;
  sessionId: string;
  sessionKey: string;
  storePath: string;
  sessionStore: Record<string, SessionEntry>;
  expectedSelection: SessionSelectionSnapshot;
  defaultProvider: string;
  defaultModel: string;
  fallbackProvider?: string;
  fallbackModel?: string;
  result: RunResult;
  incrementMemoryReminderReply?: boolean;
  /**
   * Whether this run held owner authority. Not enough on its own to mark the
   * session: `ownerAuthoritySource` says which authority it was, and only the
   * operator's own connection marks one (`runMarksSessionAsOwners`).
   */
  senderIsOwner?: boolean;
  /**
   * Which arm of the owner-authority resolver made this an owner run. Absent
   * when the caller judged its sender itself; see `runMarksSessionAsOwners`.
   */
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
}) {
  const {
    cfg,
    sessionId,
    sessionKey,
    storePath,
    sessionStore,
    expectedSelection,
    defaultProvider,
    defaultModel,
    fallbackProvider,
    fallbackModel,
    result,
  } = params;

  const usage = result.meta.agentMeta?.usage;
  const lastCallUsage = result.meta.agentMeta?.lastCallUsage;
  const promptTokens = result.meta.agentMeta?.promptTokens;
  const compactionsThisRun = Math.max(0, result.meta.agentMeta?.compactionCount ?? 0);
  const modelUsed = result.meta.agentMeta?.model ?? fallbackModel ?? defaultModel;
  const providerUsed = result.meta.agentMeta?.provider ?? fallbackProvider ?? defaultProvider;
  const accountPlan = result.meta.agentMeta?.accountPlan === true;
  const contextTokens =
    resolveContextTokensForModel({
      cfg,
      provider: providerUsed,
      model: modelUsed,
      // The caller hands us `agents.defaults.contextTokens`, which is a CAP.
      // It used to go in as an override and came straight back out as the
      // window, which is what this turn-end write then persisted (#573).
      contextTokensCap: params.contextTokensCap,
      fallbackContextTokens: DEFAULT_CONTEXT_TOKENS,
    }) ?? DEFAULT_CONTEXT_TOKENS;

  const marksSessionAsOwners = runMarksSessionAsOwners(params);
  const updatedAt = Date.now();
  const cliSessionId =
    isCliProvider(providerUsed, cfg) &&
    !result.meta.agentMeta?.cliSessionPersisted &&
    !(result.meta.aborted && result.meta.abortReason === "superseded")
      ? result.meta.agentMeta?.sessionId?.trim()
      : undefined;
  const tokenSnapshot = deriveSessionTokenUsageSnapshot({
    usage,
    lastCallUsage,
    promptTokens,
    contextTokens,
    measuredOn: { provider: providerUsed, model: modelUsed, accountPlan },
  });
  let runEstimatedCostUsd: number | undefined;
  if (hasNonzeroUsage(usage)) {
    runEstimatedCostUsd = resolveNonNegativeNumber(
      estimateUsageCost({
        usage,
        cost: resolveModelCostConfig({
          provider: providerUsed,
          model: modelUsed,
          config: cfg,
          accountPlan,
        }),
      }),
    );
  }
  // Point write (O(1)): the post-run persist only ever touches this one session's
  // row. Previously a whole-store read-modify-write (updateSessionStore) that
  // parsed + reserialised every row on every turn -- ~300ms post-run on a
  // 22k-session tenant.
  const persisted = await mutateSessionStoreEntry({
    storePath,
    sessionKey,
    mutate: (existing) => {
      // resolveSessionTranscriptFile persists the row before the run starts. If
      // it is now absent or has a different sessionId, the session was deleted
      // or reset while this run drained; never recreate or overwrite it.
      if (!existing || existing.sessionId !== sessionId) {
        return existing;
      }
      const base = existing;
      const selectionUnchanged = selectionMatchesSnapshot(base, expectedSelection);
      const next: SessionEntry = {
        ...base,
        updatedAt,
        abortedLastRun: result.meta.aborted ?? false,
      };
      if (selectionUnchanged) {
        next.contextTokens = contextTokens; // secret-scan-ok: token count, not a credential
        setSessionRuntimeModel(next, {
          provider: providerUsed,
          model: modelUsed,
        });
        if (cliSessionId) {
          setCliSessionId(next, providerUsed, cliSessionId, {
            startedHere: result.meta.agentMeta?.cliSessionStarted === true,
          });
        }
      }
      if (result.meta.systemPromptReport) {
        next.systemPromptReport = result.meta.systemPromptReport;
      }
      if (tokenSnapshot) {
        Object.assign(next, tokenSnapshot);
        if (runEstimatedCostUsd !== undefined) {
          next.estimatedCostUsd = (resolveNonNegativeNumber(base.estimatedCostUsd) ?? 0) + runEstimatedCostUsd;
        }
      }
      if (compactionsThisRun > 0) {
        next.compactionCount = (base.compactionCount ?? 0) + compactionsThisRun;
      }
      if (params.incrementMemoryReminderReply) {
        next.memoryReminderReplyCount = Math.floor(resolveNonNegativeNumber(base.memoryReminderReplyCount) ?? 0) + 1;
      }
      if (isA2aSessionKeyShape(sessionKey)) {
        delete next.ownerAuthority;
      } else if (marksSessionAsOwners) {
        next.ownerAuthority = true;
      }
      return next;
    },
  });
  if (persisted) {
    sessionStore[sessionKey] = persisted;
  } else {
    delete sessionStore[sessionKey];
  }
}
