import { isDeepStrictEqual } from "node:util";
import type { SessionEntry } from "../config/sessions.js";
import type { ModelInitiatedBy, ModelRule } from "../config/sessions/types.js";

export type ModelOverrideSelection =
  | {
      provider: string;
      model: string;
      isDefault?: boolean;
    }
  | {
      /**
       * Back to the default, with no default model to name: the route names
       * none (no provider connected). The pin is cleared all the same.
       */
      isDefault: true;
      provider?: undefined;
      model?: undefined;
    };

export function applyModelOverrideToSessionEntry(params: {
  entry: SessionEntry;
  selection: ModelOverrideSelection;
  profileOverride?: string;
  profileOverrideSource?: "auto" | "user";
  /** The account was inherited by a spawned helper (a label beside source `user`); any other pick clears it. */
  profileOverrideSpawned?: boolean;
  /**
   * Who chose this model, when it was not the operator. Every operator surface
   * omits it, and omitting it CLEARS any actor the previous selection carried
   * — otherwise an operator taking the session back would inherit the agent's
   * attribution and the divider would keep blaming the agent (#331).
   */
  initiatedBy?: ModelInitiatedBy;
  /** The rule the model is from, with `initiatedBy: "rule"`; any other pick clears the one stored. */
  modelRule?: ModelRule;
}): { updated: boolean } {
  const { entry, selection, profileOverride, initiatedBy } = params;
  const profileOverrideSource = params.profileOverrideSource ?? "user";
  let updated = false;
  let selectionUpdated = false;

  if (selection.isDefault) {
    if (entry.providerOverride) {
      delete entry.providerOverride;
      updated = true;
      selectionUpdated = true;
    }
    if (entry.modelOverride) {
      delete entry.modelOverride;
      updated = true;
      selectionUpdated = true;
    }
  } else {
    if (entry.providerOverride !== selection.provider) {
      entry.providerOverride = selection.provider;
      updated = true;
      selectionUpdated = true;
    }
    if (entry.modelOverride !== selection.model) {
      entry.modelOverride = selection.model;
      updated = true;
      selectionUpdated = true;
    }
  }

  // Another model picked on the one account fast mode was turned on for: it counts on, for the account that model is
  // placed on. With others among them it may have been left out here, and the pick doesn't turn it on.
  const account = entry.authProfileOverride?.trim();
  if (selectionUpdated && !initiatedBy && entry.fastModeFor?.accounts.every((id) => id === account)) {
    entry.fastModeFor = undefined;
  }

  // Stamp (or clear) the actor alongside the selection itself, so the two can
  // never drift apart: whoever writes the model writes who chose it.
  if (initiatedBy) {
    if (entry.modelInitiatedBy !== initiatedBy) {
      entry.modelInitiatedBy = initiatedBy;
      updated = true;
    }
  } else if (entry.modelInitiatedBy !== undefined) {
    delete entry.modelInitiatedBy;
    updated = true;
  }
  const modelRule = initiatedBy === "rule" ? params.modelRule : undefined;
  if (!isDeepStrictEqual(entry.modelRule, modelRule)) {
    if (modelRule) {
      entry.modelRule = modelRule;
    } else {
      delete entry.modelRule;
    }
    updated = true;
  }
  // What Auto decided describes Auto's own choice: anyone else's pick ends it.
  if (initiatedBy !== "auto" && entry.autoModelChoice !== undefined) {
    delete entry.autoModelChoice;
    updated = true;
  }
  // The move to a plan describes the pin it moved: any new pick ends it, and
  // the move itself stamps it again after this call (subscription-preferred-pin.ts).
  if (entry.modelOnPlan !== undefined) {
    delete entry.modelOnPlan;
    updated = true;
  }
  // The same for a promoted fallback's record: the promotion stamps it again after this call.
  if (entry.modelPromotedFrom !== undefined) {
    delete entry.modelPromotedFrom;
    updated = true;
  }

  // And for an account a move to the default wrote in the model: the move stamps it again after this call.
  if (entry.modelAccountByArc !== undefined) {
    delete entry.modelAccountByArc;
    updated = true;
  }

  // Model overrides supersede previously recorded runtime model identity.
  // If runtime fields are stale (or the override changed), clear them so status
  // surfaces reflect the selected model immediately.
  const runtimeModel = typeof entry.model === "string" ? entry.model.trim() : "";
  const runtimeProvider = typeof entry.modelProvider === "string" ? entry.modelProvider.trim() : "";
  const runtimePresent = runtimeModel.length > 0 || runtimeProvider.length > 0;
  const runtimeAligned =
    runtimeModel === selection.model && (runtimeProvider.length === 0 || runtimeProvider === selection.provider);
  if (runtimePresent && (selectionUpdated || !runtimeAligned)) {
    if (entry.model !== undefined) {
      delete entry.model;
      updated = true;
    }
    if (entry.modelProvider !== undefined) {
      delete entry.modelProvider;
      updated = true;
    }
  }

  // contextTokens are derived from the active session model. When the selected
  // model changes (or runtime model is already stale), the cached window can
  // pin the session to an older/smaller limit until another run refreshes it.
  if (entry.contextTokens !== undefined && (selectionUpdated || (runtimePresent && !runtimeAligned))) {
    delete entry.contextTokens;
    updated = true;
  }

  if (profileOverride) {
    if (entry.authProfileOverride !== profileOverride) {
      entry.authProfileOverride = profileOverride;
      updated = true;
    }
    if (entry.authProfileOverrideSource !== profileOverrideSource) {
      entry.authProfileOverrideSource = profileOverrideSource;
      updated = true;
    }
    if (entry.authProfileOverrideCompactionCount !== undefined) {
      delete entry.authProfileOverrideCompactionCount;
      updated = true;
    }
    const spawned = params.profileOverrideSpawned === true && profileOverrideSource === "user";
    if (spawned && entry.authProfileOverrideSpawned !== true) {
      entry.authProfileOverrideSpawned = true;
      updated = true;
    } else if (!spawned && entry.authProfileOverrideSpawned !== undefined) {
      delete entry.authProfileOverrideSpawned;
      updated = true;
    }
  } else {
    if (entry.authProfileOverride) {
      delete entry.authProfileOverride;
      updated = true;
    }
    if (entry.authProfileOverrideSource) {
      delete entry.authProfileOverrideSource;
      updated = true;
    }
    if (entry.authProfileOverrideSpawned !== undefined) {
      delete entry.authProfileOverrideSpawned;
      updated = true;
    }
    if (entry.authProfileOverrideCompactionCount !== undefined) {
      delete entry.authProfileOverrideCompactionCount;
      updated = true;
    }
  }

  // Clear stale fallback notice and repin notice when the user explicitly switches models.
  if (updated) {
    delete entry.fallbackNoticeSelectedModel;
    delete entry.fallbackNoticeActiveModel;
    delete entry.fallbackNoticeReason;
    delete entry.temporaryFallback;
    delete entry.poolFenceNoticeSentKey;
    delete entry.repinNotice;
    entry.updatedAt = Date.now();
  }

  return { updated };
}

/** Split a `provider/model` ref on its first `/`, or return undefined when either side is empty. */
export function splitExplicitModelRef(ref: string): { provider: string; model: string } | undefined {
  const trimmed = ref.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) {
    return undefined;
  }
  const provider = trimmed.slice(0, slash).trim();
  const model = trimmed.slice(slash + 1).trim();
  if (!provider || !model) {
    return undefined;
  }
  return { provider, model };
}

/**
 * Parse an explicit `provider/model` ref on its first `/` and write it as the
 * session's pin (`providerOverride`/`modelOverride`) through the single override
 * writer (`applyModelOverrideToSessionEntry`). Refs without a non-empty provider
 * and model leave the entry untouched.
 */
export function applyModelRefOverrideToSessionEntry(params: {
  entry: SessionEntry;
  ref: string;
  /** The account a person named with the model; none clears the one the session had. */
  profileOverride?: string;
  initiatedBy?: ModelInitiatedBy;
}): { updated: boolean } {
  const selection = splitExplicitModelRef(params.ref);
  if (!selection) {
    return { updated: false };
  }
  return applyModelOverrideToSessionEntry({
    entry: params.entry,
    selection,
    ...(params.profileOverride ? { profileOverride: params.profileOverride } : {}),
    ...(params.initiatedBy ? { initiatedBy: params.initiatedBy } : {}),
  });
}

/**
 * The effort level follows the model, not the chat.
 *
 * When a fallback candidate is PROMOTED into the session's own selection, the
 * level sitting on the entry was chosen against the model the chat is leaving:
 * on the mai thread of 2026-09-15 it was that model's configured default, and
 * on the tenant-1a2b3c4e read of 0.3.238 it was typed into the very
 * `sessions.patch` that set the pin, which is why it reads back with source
 * `session`. Providers do not share an effort vocabulary (operator,
 * 2026-09-15), so carrying it onto the substitute makes every later turn run
 * the promoted model at a level nothing configured for it -- the sibling chat
 * pinned to the same served model with no level ran its own default instead.
 *
 * The one exception is a level the operator typed on THIS turn (a `/think`
 * directive, the leading shorthand, `--think`): that is a live instruction
 * about the turn, not a property of the model it was aimed at, and it is the
 * same level the walk already carries to whichever candidate answers
 * (`agents/thinking-resolution.ts`).
 *
 * Ruling O3 (2026-09-04, "the effort level follows the default") says the same
 * thing for the picker's manual switch, which `gateway/sessions-patch.ts`
 * already honours; the automatic move is the same event. One owner for the
 * rule because two writers promote: the agent command
 * (`agents/command/session-store.ts`) and the auto-reply runner
 * (`auto-reply/reply/agent-runner.ts`).
 *
 * Returns whether the level was dropped.
 */
export function dropThinkingLevelDisplacedByPromotion(
  entry: SessionEntry,
  turnThinkingLevel: string | undefined,
): boolean {
  if (entry.thinkingLevel === undefined || entry.thinkingLevel === turnThinkingLevel) {
    return false;
  }
  delete entry.thinkingLevel;
  return true;
}
