/**
 * The models Auto may choose for a chat, one per model rather than one per
 * provider (private-repo 1p/tasks/auto-model-tool.md).
 *
 * The catalogue's families say which rows are the same model, so Claude Opus
 * 5.5 is one choice whether a subscription, Anthropic's API or a gateway
 * serves it. Each choice keeps its rows in routing's own provider order, the
 * order the implicit default tries providers, so the first row is the one
 * routing would try first and the one Auto pins when the choice wins.
 */

import type { AccountKind } from "../../canon/account-kind.js";
import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { EFFORT_LEVEL_ORDER, type EffortLevel } from "../../catalog/catalogue-format.js";
import {
  type AutoModelRow,
  curatedAutoModelRows,
  curatedEffortSpec,
  curatedModelGrades,
  curatedRowsForProvider,
  type EffortSpec,
  effortSpecForModel,
  type GlobalGrades,
  isDisabledModel,
} from "../../catalog/curated-models.js";
import { clampEffortLevel } from "../../catalog/effort-ladder.js";
import { ensureAuthProfileStore, withAuthProfileStoreReadScope } from "../auth-profiles/store.js";
import { isVirtualAccountCredential } from "../auth-profiles/virtual-account-fields.js";
import { modelKey } from "../model-key.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { isDelegatedManualOnly } from "../providers/discovered-model-metadata.js";
import { parseEffortVariantId } from "../providers/effort-variant-folding.js";
import { synthesizeVirtualAccountModel } from "../providers/virtual-account-models.js";

/** One row that can serve a choice, and the kind of account behind its provider. */
export interface AutoServingRow {
  provider: string;
  id: string;
  kind?: AccountKind;
  /** Ready `@profileId` selected from an Auto list's pinned accounts in active pool order. */
  profileId?: string;
}

/** One model Auto may choose, as the decision model is shown it. */
export interface AutoModelChoice {
  /** The option id: the model's family, or `provider/id` for a row with none. */
  key: string;
  name: string;
  tagline?: string;
  /** When the model came out: its earliest row's release date, ISO YYYY-MM-DD. */
  releasedAt?: string;
  grades: GlobalGrades | null;
  /** The first row's, since that is the row a win pins. */
  contextWindow?: number;
  vision: boolean;
  effort: EffortSpec;
  /** Never empty; the first is the row a win pins. */
  rows: AutoServingRow[];
}

export interface AutoCandidateParams {
  /**
   * The connected providers in routing's own order (the router's
   * autoProvidersInRoutingOrder): a choice's rows keep this order, so the row
   * a win pins is the one routing would try first.
   */
  providers: readonly string[];
  /** Model keys the operator ignored; automatic choice never takes one. */
  ignored: ReadonlySet<string>;
  /** Additional unavailable model keys (e.g. `model_not_found` quarantine) excluded from Auto. */
  unavailable?: ReadonlySet<string>;
  /**
   * Whether the one rule and unified availability let this row run by itself for chat:
   * Auto chooses by itself, so it offers only those. When `only` pins `@profileId`s for a
   * model, `allowedProfileIds` restricts evaluation strictly to those profiles.
   */
  routable?: (row: { provider: string; model: string; allowedProfileIds?: readonly string[] }) => boolean;
  /** Ready profiles in active pool order for a `(provider, model, allowedProfileIds?)` row. */
  readyProfiles?: (row: {
    provider: string;
    model: string;
    allowedProfileIds?: readonly string[];
  }) => readonly string[];
  /** An Auto pick's listed model keys: only these rows are offered. Absent or empty: every eligible row. */
  only?: ReadonlySet<string>;
  kindOf: (provider: string) => AccountKind | undefined;
  /** The catalogue's rows for a provider; tests hand in their own. */
  rowsOf?: (provider: string) => readonly AutoModelRow[];
}

const EFFORT_RANK = new Map<EffortLevel, number>(EFFORT_LEVEL_ORDER.map((level, index) => [level, index] as const));

function parseAutoEntry(
  entry: string,
): { key: string; provider: string; model: string; profileId?: string } | undefined {
  const { ref } = splitTrailingThinkingLevel(entry.trim());
  const { model: bare, profile } = splitTrailingAuthProfile(ref);
  const trimmed = bare.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash >= trimmed.length - 1) {
    return undefined;
  }
  const provider = trimmed.slice(0, slash);
  const model = trimmed.slice(slash + 1);
  const profileId = profile?.trim() || undefined;
  return {
    key: modelKey(provider, model),
    provider,
    model,
    ...(profileId ? { profileId } : {}),
  };
}

function synthesizeAutoRow(params: {
  provider: string;
  modelId: string;
  wireModelId?: string;
  allowUncurated: boolean;
}): AutoModelRow | undefined {
  const modelId = params.modelId.trim();
  if (!modelId || isDisabledModel(`${params.provider}/${modelId}`)) {
    return undefined;
  }
  const synth = synthesizeVirtualAccountModel({
    provider: params.provider,
    modelId,
    ...(params.wireModelId ? { wireModelId: params.wireModelId } : {}),
  });
  if (
    synth.manualOnly === true ||
    isDelegatedManualOnly({ provider: params.provider, modelId, canonicalRef: synth.canonicalRef })
  ) {
    return undefined;
  }
  const input = synth.definition.input ?? ["text"];
  if (!input.includes("text") || synth.capabilities?.chat === "unsupported") {
    return undefined;
  }
  if (!params.allowUncurated) {
    // Open Auto admits virtual-account rows only when backed by a curated maker model graded native-agentic.
    if (!synth.canonicalRef || synth.capabilities?.agentic !== "native") {
      return undefined;
    }
  } else if (synth.capabilities?.agentic && synth.capabilities.agentic !== "native") {
    return undefined;
  }

  let family: string | undefined;
  let grades: AutoModelRow["grades"] = { global: null, provider: null };
  let effort: EffortSpec = effortSpecForModel({
    provider: params.provider,
    id: modelId,
    reasoning: synth.definition.reasoning,
  });

  const parsedVariant = parseEffortVariantId(modelId);
  const canonicalRef = synth.canonicalRef;
  if (canonicalRef) {
    const slash = canonicalRef.indexOf("/");
    if (slash > 0) {
      const canonProvider = canonicalRef.slice(0, slash);
      const canonId = canonicalRef.slice(slash + 1);
      const canonRow = curatedRowsForProvider(canonProvider).find((row) => row.id === canonId);
      if (canonRow && !synth.variant) {
        family = canonRow.family ?? canonRow.id;
      }
      grades = curatedModelGrades(canonProvider, canonId) ?? grades;
      const canonEffort = curatedEffortSpec(canonProvider, canonId);
      if (canonEffort) {
        effort = { ...canonEffort, levels: [...canonEffort.levels] };
      }
    }
  } else if (parsedVariant.baseId !== modelId) {
    const baseGrades = curatedModelGrades(params.provider, parsedVariant.baseId);
    if (baseGrades) {
      grades = baseGrades;
    }
    const baseEffort = curatedEffortSpec(params.provider, parsedVariant.baseId);
    if (baseEffort) {
      effort = { ...baseEffort, levels: [...baseEffort.levels] };
    }
  }

  if (synth.effortWithoutOff && effort.levels.includes("off") && effort.levels.length > 1) {
    const levels = effort.levels.filter((level) => level !== "off");
    effort = {
      ...effort,
      levels,
      native: clampEffortLevel(effort.native, { ...effort, levels }),
      default: clampEffortLevel(effort.default, { ...effort, levels }),
    };
  }
  if (synth.effortCeiling) {
    const maxRank = EFFORT_RANK.get(synth.effortCeiling);
    if (maxRank !== undefined) {
      const filtered = effort.levels.filter((level) => (EFFORT_RANK.get(level) ?? -1) <= maxRank);
      if (filtered.length > 0) {
        const levels = filtered.includes(synth.effortCeiling) ? filtered : [...filtered, synth.effortCeiling];
        effort = {
          ...effort,
          levels,
          native: clampEffortLevel(effort.native, { ...effort, levels }),
          default: clampEffortLevel(effort.default, { ...effort, levels }),
        };
      }
    }
  }

  const vision = synth.capabilities?.vision !== "unsupported" && input.includes("image");
  return {
    provider: params.provider,
    id: modelId,
    name: synth.definition.name || modelId,
    ...(family ? { family } : {}),
    ...(synth.definition.tagline ? { tagline: synth.definition.tagline } : {}),
    ...(synth.definition.releasedAt ? { releasedAt: synth.definition.releasedAt } : {}),
    ...(synth.contextWindowKnown && synth.definition.contextWindow
      ? { contextWindow: synth.definition.contextWindow }
      : {}),
    vision,
    effort,
    grades,
  };
}

/**
 * Curated + connected virtual-account (`servedModels`) + explicitly listed (`only`) rows for one provider.
 * Every row still passes through `routable` / `evaluateAvailability`, so unapproved or disabled accounts are never admitted.
 */
export function autoModelRowsForProvider(provider: string, opts?: { only?: ReadonlySet<string> }): AutoModelRow[] {
  const rows: AutoModelRow[] = [...curatedAutoModelRows(provider)];
  const seen = new Set(rows.map((row) => row.id.trim().toLowerCase()));
  const normProvider = normalizeProviderIdForAuth(provider);

  // 1. Virtual accounts serving this provider (e.g. google-antigravity via CLIProxyAPI).
  let store: ReturnType<typeof ensureAuthProfileStore> | null = null;
  try {
    store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  } catch {
    store = null;
  }
  if (store?.profiles) {
    for (const cred of Object.values(store.profiles)) {
      if (!isVirtualAccountCredential(cred)) {
        continue;
      }
      if (normalizeProviderIdForAuth(cred.provider) !== normProvider) {
        continue;
      }
      for (const rawModelId of cred.servedModels) {
        const id = rawModelId.trim();
        const lower = id.toLowerCase();
        if (!id || seen.has(lower)) {
          continue;
        }
        const synthRow = synthesizeAutoRow({
          provider,
          modelId: id,
          wireModelId: cred.wireModelIds?.[id],
          allowUncurated: false,
        });
        if (synthRow) {
          seen.add(lower);
          rows.push(synthRow);
        }
      }
    }
  }

  // 2. Explicit `only` entries (narrowed Auto lists) for uncurated/custom models on this provider.
  if (opts?.only && opts.only.size > 0) {
    for (const entry of opts.only) {
      const parsed = parseAutoEntry(entry);
      if (!parsed || normalizeProviderIdForAuth(parsed.provider) !== normProvider) {
        continue;
      }
      const lower = parsed.model.trim().toLowerCase();
      if (!lower || seen.has(lower)) {
        continue;
      }
      const synthRow = synthesizeAutoRow({
        provider,
        modelId: parsed.model,
        allowUncurated: true,
      });
      if (synthRow) {
        seen.add(lower);
        rows.push(synthRow);
      }
    }
  }

  return rows;
}

/** The models Auto may choose, in the providers' order. Empty when nothing is eligible. */
export function autoModelChoices(params: AutoCandidateParams): AutoModelChoice[] {
  // `routable` asks the accounts store for every curated row: one store for the whole list (whole-scan audit, row 3).
  return withAuthProfileStoreReadScope(() => autoModelChoicesInScope(params));
}

function autoModelChoicesInScope(params: AutoCandidateParams): AutoModelChoice[] {
  const rowsOf = params.rowsOf ?? curatedAutoModelRows;
  let bareOnly: Set<string> | undefined;
  const profileConstraints = new Map<string, { profiles: string[]; hasUnpinned: boolean }>();
  if (params.only && params.only.size > 0) {
    bareOnly = new Set<string>();
    for (const entry of params.only) {
      const parsed = parseAutoEntry(entry);
      if (parsed) {
        bareOnly.add(parsed.key);
        const state = profileConstraints.get(parsed.key) ?? { profiles: [], hasUnpinned: false };
        if (parsed.profileId) {
          if (!state.profiles.includes(parsed.profileId)) {
            state.profiles.push(parsed.profileId);
          }
        } else {
          state.hasUnpinned = true;
        }
        profileConstraints.set(parsed.key, state);
      } else {
        const bare = splitTrailingAuthProfile(splitTrailingThinkingLevel(entry).ref).model.trim();
        if (bare) {
          bareOnly.add(bare);
        }
      }
    }
  }
  const byKey = new Map<string, Array<{ row: AutoModelRow; profileId?: string }>>();
  for (const provider of new Set(params.providers)) {
    for (const row of rowsOf(provider)) {
      const key = modelKey(row.provider, row.id);
      if (
        params.ignored.has(key) ||
        params.unavailable?.has(key) ||
        (bareOnly && bareOnly.size > 0 && !bareOnly.has(key))
      ) {
        continue;
      }
      const constraint = profileConstraints.get(key);
      const allowedProfileIds =
        constraint && !constraint.hasUnpinned && constraint.profiles.length > 0 ? constraint.profiles : undefined;
      const query = {
        provider: row.provider,
        model: row.id,
        ...(allowedProfileIds ? { allowedProfileIds } : {}),
      };
      if (params.routable && !params.routable(query)) {
        continue;
      }
      const ready = constraint && constraint.profiles.length > 0 ? (params.readyProfiles?.(query) ?? []) : [];
      const readyProfileId =
        ready.length > 0
          ? allowedProfileIds
            ? ready[0]
            : (constraint?.profiles.find((id) => ready.includes(id)) ?? ready[0])
          : undefined;
      const choiceKey = row.family ?? key;
      const entries = byKey.get(choiceKey);
      const item = { row, ...(readyProfileId ? { profileId: readyProfileId } : {}) };
      if (entries) {
        entries.push(item);
      } else {
        byKey.set(choiceKey, [item]);
      }
    }
  }
  return [...byKey.entries()].map(([key, items]): AutoModelChoice => {
    const rows = items.map((item) => item.row);
    const first = rows[0];
    const grades = rows.map((row) => row.grades.global).find((global) => global !== null) ?? null;
    // The maker's own row describes the model best; any row with a tagline will do otherwise.
    const reference = grades?.reference
      ? rows.find((row) => modelKey(row.provider, row.id) === grades.reference)
      : undefined;
    const tagline = reference?.tagline ?? rows.find((row) => row.tagline)?.tagline;
    // ISO dates sort as text; the earliest row is when the model came out.
    const releasedAt = rows
      .map((row) => row.releasedAt)
      .filter((date): date is string => typeof date === "string")
      .toSorted()[0];
    return {
      key,
      name: grades?.name ?? first.name,
      ...(tagline ? { tagline } : {}),
      ...(releasedAt ? { releasedAt } : {}),
      grades,
      ...(first.contextWindow ? { contextWindow: first.contextWindow } : {}),
      vision: first.vision,
      effort: first.effort,
      rows: items.map(({ row, profileId }) => {
        const kind = params.kindOf(row.provider);
        return {
          provider: row.provider,
          id: row.id,
          ...(kind ? { kind } : {}),
          ...(profileId ? { profileId } : {}),
        };
      }),
    };
  });
}
