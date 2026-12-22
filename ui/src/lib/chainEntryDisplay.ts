import { displayModelName, resolveProviderFamily } from "@/components/modelProviders";
import { parseVirtualVia, stripInternalViaIds } from "@/lib/accountPoolDisplay";
import {
  formatChainEntry,
  splitTrailingThinkingLevel,
  type ChainEntryHarness,
  type ChainEntryThinkingLevel,
} from "@/lib/chainEntry";
import { runOnOption } from "@/lib/chainEntryHarness";
import { splitEntryProfile } from "@/lib/providerAccountKind";
import type { ProviderMeta } from "@/monitors/hooks";

export interface ParsedChainEntryRef {
  /** Entry with trailing `[level]` removed, preserving any `@profileId` (for stable row ids and `formatChainEntry`). */
  refWithoutThinking: string;
  /** Bare model ref (`provider/model` or `model`) with both `[level]` and `@profileId` removed. */
  modelRef: string;
  /** Pinned auth profile id when present (`google-antigravity:via:cliproxy:a8`, `anthropic:work`, ...). */
  profile?: string;
  /** Valid trailing thinking level (`low`, `medium`, `high`, ...), if present. */
  thinking?: ChainEntryThinkingLevel;
  /** Valid trailing harness preference (`arc`, `claude`, ...), if present. Absent means Auto. */
  harness?: ChainEntryHarness;
}

/** Parse `provider/model[@profileId][ [level,harness=<id>] ]` into its model ref, optional profile id, optional thinking level, and optional harness. */
export function parseChainEntryRef(raw: string): ParsedChainEntryRef {
  const { ref: refWithoutThinking, thinking, harness } = splitTrailingThinkingLevel(raw);
  const { model: modelRef, profile } = splitEntryProfile(refWithoutThinking);
  return {
    refWithoutThinking,
    modelRef,
    ...(profile ? { profile } : {}),
    ...(thinking ? { thinking } : {}),
    ...(harness ? { harness } : {}),
  };
}

export interface ChainModelCandidate {
  provider: string;
  id: string;
  name?: string;
  foldedIds?: string[];
}

/**
 * Resolve a chain entry (with optional `@profileId` and `[level]`) against the connected model list,
 * matching canonical `provider/id`, bare `id`, or folded effort-sibling `foldedIds`.
 */
export function resolveChainEntryModel<T extends ChainModelCandidate>(
  raw: string,
  models: readonly T[],
): T | undefined {
  const { modelRef } = parseChainEntryRef(raw);
  if (!modelRef) return undefined;
  return (
    models.find((m) => `${m.provider}/${m.id}` === modelRef || m.id === modelRef) ??
    models.find((m) =>
      Boolean(m.foldedIds?.some((fid) => `${m.provider}/${fid}` === modelRef || fid === modelRef)),
    )
  );
}

const VIA_PROFILE_RE = /^(?:([^:]+):)?via:([^:]+):.+$/i;
const HAS_RAW_VIA_ID_RE = /(?:^|[\s:(·@-])(?:[a-z0-9_-]+:)?via:[a-z0-9_-]+(?::[a-z0-9_-]+)+/i;

function fallbackViaLabelFromProfile(profileId: string): string | undefined {
  const match = VIA_PROFILE_RE.exec(profileId.trim());
  if (!match) return undefined;
  const adapter = match[2]?.trim();
  if (!adapter) return undefined;
  return resolveProviderFamily(adapter).label;
}

/** Find the connected provider row matching a pinned `@profileId`. */
export function findPinnedProviderRow<T extends Pick<ProviderMeta, "id" | "provider">>(
  profileId: string | undefined,
  provider: string | undefined,
  providers: readonly T[] | undefined,
): T | undefined {
  if (!profileId || !providers?.length) return undefined;
  const target = provider?.trim().toLowerCase();
  return (
    (target
      ? providers.find((row) => row.id === profileId && row.provider.trim().toLowerCase() === target)
      : undefined) ?? providers.find((row) => row.id === profileId)
  );
}

/**
 * Human-readable account label for a pinned `@profileId` chain entry.
 *
 * Examples:
 * - Virtual account with customName "D2" + via "CLIProxyAPI" -> "D2 · via CLIProxyAPI"
 * - Unnamed virtual account (`google-antigravity:via:cliproxy:a8`) -> "via CLIProxyAPI" (or with provider fallback)
 * - Direct account with customName "Work" -> "Work" (or "Claude · Work" when `includeProviderWhenUnnamed` is true)
 * - Direct account `anthropic:work` with no customName -> "work" (or "Claude · work")
 *
 * Never leaks raw `via:<adapter>:<prefix>` or `<provider>:via:...` internal profile IDs.
 */
export function formatPinnedAccountLabel(
  profileId: string,
  options: {
    provider?: string;
    providers?: readonly ProviderMeta[];
    /** When true, prefix direct or unnamed virtual accounts with the provider family label. */
    includeProviderWhenUnnamed?: boolean;
  } = {},
): string | undefined {
  const row = findPinnedProviderRow(profileId, options.provider, options.providers);
  const resolvedProvider = row?.provider ?? options.provider;
  const providerLabel = resolvedProvider ? resolveProviderFamily(resolvedProvider).label : undefined;

  const parsedVia = parseVirtualVia(row?.via);
  const viaLabel =
    parsedVia?.label?.trim() ||
    (typeof row?.via?.label === "string" && row.via.label.trim() ? row.via.label.trim() : undefined) ||
    fallbackViaLabelFromProfile(profileId);

  const humanName =
    stripInternalViaIds(row?.customName) ??
    stripInternalViaIds(row?.account?.email) ??
    stripInternalViaIds(row?.account?.name);

  if (viaLabel) {
    if (humanName) {
      if (humanName.toLowerCase().includes(`via ${viaLabel.toLowerCase()}`)) {
        return humanName;
      }
      return `${humanName} · via ${viaLabel}`;
    }
    if (options.includeProviderWhenUnnamed && providerLabel) {
      return `${providerLabel} · via ${viaLabel}`;
    }
    return `via ${viaLabel}`;
  }

  if (humanName) {
    if (options.includeProviderWhenUnnamed && providerLabel) {
      if (
        humanName.toLowerCase() === providerLabel.toLowerCase() ||
        humanName.toLowerCase().startsWith(`${providerLabel.toLowerCase()} `)
      ) {
        return humanName;
      }
      return `${providerLabel} · ${humanName}`;
    }
    return humanName;
  }

  // Fallback for direct profile ids (e.g. `anthropic:work` -> `work`; `anthropic:default` -> provider label / undefined).
  const colon = profileId.indexOf(":");
  const suffix = colon >= 0 ? profileId.slice(colon + 1).trim() : profileId.trim();
  const cleanSuffix = stripInternalViaIds(suffix);
  if (cleanSuffix && cleanSuffix.toLowerCase() !== "default") {
    if (options.includeProviderWhenUnnamed && providerLabel) {
      return `${providerLabel} · ${cleanSuffix}`;
    }
    return cleanSuffix;
  }
  return options.includeProviderWhenUnnamed ? providerLabel : undefined;
}

/**
 * Format a routing chain entry for inline display (`ChainRefs`, warning banners,
 * simulator fallbacks).
 *
 * - Entries pinned to an account (`@<profileId>`), carrying raw `:via:` tokens, or
 *   pointing at a folded effort-sibling model render as clean human labels:
 *   `Gemini 4 Neon (D2 · via CLIProxyAPI) [high]` — never leaking raw `:via:cliproxy:a8`
 *   or folded effort suffixes like `-xhigh`.
 * - Plain unpinned `provider/model[low]` refs render untouched so compact mono refs
 *   and existing tests remain unchanged.
 */
export function formatChainRefDisplay(
  raw: string,
  options: {
    models?: readonly ChainModelCandidate[];
    providers?: readonly ProviderMeta[];
    /** When true, omit the harness label from the formatted string (e.g. when a separate Run on badge renders it). */
    stripHarness?: boolean;
  } = {},
): string {
  const { modelRef, profile, thinking, harness } = parseChainEntryRef(raw);
  const models = options.models ?? [];
  const matched = resolveChainEntryModel(raw, models);
  const isFoldedSibling = Boolean(
    matched && matched.id !== modelRef && `${matched.provider}/${matched.id}` !== modelRef,
  );
  const hasRawVia = HAS_RAW_VIA_ID_RE.test(raw);

  if (!profile && !hasRawVia && !isFoldedSibling) {
    if (!harness) {
      return raw;
    }
    const withoutHarness = formatChainEntry(raw, thinking ?? null, null);
    return options.stripHarness
      ? withoutHarness
      : `${withoutHarness} · ${runOnOption(harness).badgeLabel}`;
  }

  const slash = modelRef.indexOf("/");
  const provider = matched?.provider ?? (slash > 0 ? modelRef.slice(0, slash) : undefined);
  const fallbackId = slash > 0 ? modelRef.slice(slash + 1) : modelRef;
  const cleanFallbackId = stripInternalViaIds(fallbackId) ?? fallbackId;
  const modelLabel = matched
    ? displayModelName({ id: matched.id, name: matched.name, provider: matched.provider })
    : displayModelName({ id: cleanFallbackId, provider });

  const accountLabel = profile
    ? formatPinnedAccountLabel(profile, {
        provider,
        providers: options.providers,
        includeProviderWhenUnnamed: false,
      })
    : undefined;

  const parts = [modelLabel];
  if (accountLabel) parts.push(`(${accountLabel})`);
  if (thinking) parts.push(`[${thinking}]`);
  if (harness && !options.stripHarness) {
    parts.push(`· ${runOnOption(harness).badgeLabel}`);
  }
  return parts.join(" ");
}
