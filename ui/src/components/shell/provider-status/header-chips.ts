/**
 * Pure helpers behind the provider status panel (private-repo/1p/plans/ui-shell/ B28: moved
 * verbatim out of Layout.tsx). No React here: the per-account chip fan-out,
 * the operator's ordering, the tab list, the alert resolution and the
 * footer's freshness line, so each can be unit-tested directly
 * (Layout.headerChips.test.ts). What a tile says is ./tile-state.ts; the
 * control that renders them is ./ProviderStatusIndicator.tsx.
 */
import type {
  ProviderAccount,
  ProviderAccountsMap,
  ProviderUsageSnapshot,
  ProviderUsageWindow,
} from "@/gateway/jobsApi";
import {
  formatProviderUsageFreshness,
  providerUsageAccountIssue,
  type ProviderAccountCooldown,
  type ProviderAccountIssue,
} from "@/gateway/providerUsage";
import {
  allAccountsOperatorDisabled,
  isDisableStanding,
  providerFamilySwitchedOff,
  type ProviderProfileRow,
} from "@/gateway/providerAccounts";
import type { ModelRouterDeclaration } from "@/monitors/hooks";
import type { ProviderHeaderChipMode } from "@/lib/providerConnectCards";
import { formatDurationSpan } from "@/lib/duration";
import { accountDisplayName } from "@/lib/accountName";
import { sanitizeTileAccountLabel } from "@/lib/accountPoolDisplay";
import { isAccountNotUsedInArc } from "@/lib/accountUse";
import { providerDisplayName } from "@/lib/provider-display";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";

function pickHeaderWindows(windows: { label: string; usedPercent: number }[]): number[] {
  const clamp = (w: { usedPercent: number }) => Math.round(Math.max(0, Math.min(100, w.usedPercent)));
  // Put the aggregate short and weekly meters first, then retain model-specific
  // meters. Current provider payloads can expose two or three useful buckets.
  const findIndex = (re: RegExp, excluded: Set<number>) => {
    const matches = windows
      .map((window, index) => ({ window, index }))
      .filter(({ window, index }) => !excluded.has(index) && re.test(window.label));
    if (matches.length === 0) return -1;
    matches.sort((a, b) => a.window.label.length - b.window.label.length);
    return matches[0].index;
  };

  const selected = new Set<number>();
  const h5 = findIndex(/5\s*h/i, selected);
  if (h5 >= 0) selected.add(h5);
  const weekly = findIndex(/week/i, selected);
  const daily = weekly >= 0 ? -1 : findIndex(/dai?l/i, selected);
  if (weekly >= 0) selected.add(weekly);
  else if (daily >= 0) selected.add(daily);
  for (let index = 0; index < windows.length && selected.size < 3; index += 1) {
    selected.add(index);
  }
  return Array.from(selected, (index) => clamp(windows[index]));
}

export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(0)}k`;
  return String(tokens);
}

export interface SessionTokenWindowBucket {
  totalTokens: number;
  sessionCount: number;
}

export interface SessionTokenUsage {
  hour: SessionTokenWindowBucket;
  day: SessionTokenWindowBucket;
  week: SessionTokenWindowBucket;
}

/** Known header display labels when an older runtime or bare test fixture omits `providerDisplay`. */
type HeaderProviderFamily = string;

const FALLBACK_HEADER_FAMILY_NAMES: Readonly<Record<string, string>> = {
  anthropic: "Claude",
  "openai-codex": "ChatGPT",
  openai: "ChatGPT",
  "google-antigravity": "Antigravity",
  antigravity: "Google",
  kimi: "Kimi Code",
  "kimi-code": "Kimi Code",
  "kimi-coding": "Kimi Code",
  moonshot: "Kimi API",
  xai: "Grok",
  ollama: "Ollama",
  "cloud-ollama": "Ollama",
  "ollama-cloud": "Ollama",
};

const FALLBACK_FAMILY_TO_PROVIDER: Readonly<Record<string, string>> = {
  claude: "anthropic",
  chatgpt: "openai-codex",
  antigravity: "google-antigravity",
  google: "antigravity",
  "kimi code": "kimi",
  "kimi api": "moonshot",
  grok: "xai",
  ollama: "ollama",
};

function canonicalHeaderGroup(providerId: string, accounts: ProviderAccountsMap | null): string {
  const norm = providerId.trim().toLowerCase();
  const metaFamily = accounts?.providerDisplays?.[norm]?.familyId?.trim().toLowerCase();
  if (metaFamily) return metaFamily;
  if (norm === "kimi-code" || norm === "kimi-coding") return "kimi";
  if (norm === "openai") return "openai-codex";
  if (norm.includes("ollama")) return "ollama";
  return norm;
}

function headerFamilyLabel(
  providerId: string,
  accounts: ProviderAccountsMap | null,
  snapshotDisplayName?: string,
  memberIds: readonly string[] = [],
): string {
  const candidates = [...new Set([providerId, ...memberIds].map((id) => id.trim().toLowerCase()).filter(Boolean))];
  for (const id of candidates) {
    const familyId = accounts?.providerDisplays?.[id]?.familyId?.trim();
    if (familyId) return familyId;
  }
  for (const id of candidates) {
    if (id.includes("ollama")) return "Ollama";
    const fallback = FALLBACK_HEADER_FAMILY_NAMES[id];
    if (fallback) return fallback;
  }
  for (const id of candidates) {
    const display = accounts?.providerDisplays?.[id]?.displayName?.trim();
    if (display) return display;
  }
  if (snapshotDisplayName?.trim()) return snapshotDisplayName.trim();
  return providerDisplayName(memberIds[0] ?? providerId);
}

function safeChipFamily(
  chip: Pick<HeaderChip, "family" | "providerId" | "provider" | "account">,
): string {
  const direct = typeof chip.family === "string" ? chip.family.trim() : "";
  if (direct) return direct;
  const providerId = chip.provider?.provider ?? chip.account?.provider ?? chip.providerId;
  const fromProvider = providerId?.trim() ? providerDisplayName(providerId.trim()) : "";
  return fromProvider || "Provider";
}

/**
 * Does this tile's provider supply usage: a usage reader in the runtime (`UsageProviderId`,
 * runtime/src/infra/provider-usage.types.ts) reporting its limits or balance? Driven by
 * `headerChipMode` (Slice 6C) and `countsTokens`, with clean fallbacks for snapshots and
 * legacy fixtures.
 */
export function headerChipSuppliesUsage(
  chip: Pick<HeaderChip, "family" | "countsTokens" | "viaLabel" | "headerChipMode"> & {
    provider?: ProviderUsageSnapshot | null;
    usageKind?: ProviderUsageSnapshot["usageKind"];
  },
): boolean {
  if (chip.countsTokens || chip.headerChipMode === "token-count") return false;
  if (
    chip.headerChipMode === "usage" ||
    chip.headerChipMode === "sign-in" ||
    chip.usageKind === "cpa-key-billing" ||
    isCpaKeyBillingUsage(chip.provider) ||
    Boolean(chip.viaLabel) ||
    Boolean(chip.provider?.viaLabel) ||
    Boolean(chip.provider?.profileId)
  ) {
    return true;
  }
  const familyKey = typeof chip.family === "string" ? chip.family.trim().toLowerCase() : "";
  const knownProvider = familyKey ? FALLBACK_FAMILY_TO_PROVIDER[familyKey] : undefined;
  return knownProvider !== undefined && knownProvider !== "ollama";
}

/** A per-key billing usage snapshot (`cpa-key-billing`): remaining-% meters, per-key plan, and one tile per key. */
export function isCpaKeyBillingUsage(snapshot: ProviderUsageSnapshot | null | undefined): boolean {
  return snapshot?.usageKind === "cpa-key-billing";
}

/** The active cooldown for a chip. Cooldown is per-ACCOUNT now (keyed by
 *  profileId in `cooldowns.list`), so a chip greys only when its own account is
 *  cooled; a placeholder chip with no profileId never greys. When every account
 *  of a provider is cooled, each of its chips greys individually. */
export function cooldownForChip(
  cooldowns: Record<string, ProviderAccountCooldown>,
  profileId?: string,
): ProviderAccountCooldown | null {
  return profileId ? (cooldowns[profileId] ?? null) : null;
}

/**
 * The windows a tile's meter reads: a spent model group (`accountWide: false`, Antigravity's "Claude and GPT models")
 * leaves the account serving its other groups, so the meter follows those (4.0.47 soak, A-1201-10). All of them when
 * every window is a spent group.
 */
export function servingWindows(windows: ProviderUsageWindow[]): ProviderUsageWindow[] {
  const serving = windows.filter(
    (window) => !(window.accountWide === false && (window.blocked === true || window.usedPercent >= 100)),
  );
  return serving.length > 0 ? serving : windows;
}

/** A chip's pause: its account's Arc cooldown, an external provider/adapter cooldown carried by the standard
 *  snapshot (`externalCooldown`), or a harness sign-in resting on its own limit (`resting`, no profileId). */
export function chipCooldown(
  cooldowns: Record<string, ProviderAccountCooldown>,
  chip: HeaderChip,
  now: number = Date.now(),
): ProviderAccountCooldown | null {
  const own = cooldownForChip(cooldowns, chip.profileId);
  if (own) return own;
  const external = chip.provider?.externalCooldown;
  if (external && typeof external.until === "number" && external.until > now) {
    return {
      profileId: chip.profileId ?? "",
      provider: chip.providerId ?? chip.account?.provider ?? chip.provider?.provider ?? "",
      label: chip.name ?? safeChipFamily(chip),
      until: external.until,
      reason: external.reason ?? "rate_limit",
    };
  }
  const resting = chip.provider?.resting;
  if (resting) {
    return {
      profileId: "",
      provider: chip.provider!.provider,
      label: chip.name ?? safeChipFamily(chip),
      until: resting.until,
      reason: resting.reason,
    };
  }
  return null;
}

/** Compact, live-counting "time remaining" for the cooldown banner. Shows
 *  seconds while under an hour so it visibly ticks down, coarser above. */
export function formatRemaining(ms: number): string {
  if (ms <= 0) return "any moment";
  const total = Math.floor(ms / 1000);
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600) % 24;
  const d = Math.floor(total / 86400);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

export type HeaderChip = {
  key: string;
  /** Provider-family name -- drives the glyph, status link and cooldown lookup. */
  family: HeaderProviderFamily;
  /** Provider id for usageKind-driven or adapter-backed tiles before a usage snapshot arrives. */
  providerId?: string;
  /** Usage kind carried onto placeholder tiles before a usage snapshot arrives. */
  usageKind?: ProviderUsageSnapshot["usageKind"];
  /** Header chip mode from the active provider manifest (`usage` | `token-count` | `sign-in` | `none`). */
  headerChipMode?: ProviderHeaderChipMode;
  /** Optional adapter/router transport display label (e.g. "CLIProxyAPI"), shown inside the detail popup only. */
  viaLabel?: string;
  profileId?: string;
  poolMemberIds?: readonly string[];
  provider: ProviderUsageSnapshot | null;
  percents: number[];
  max: number;
  tokenUsage: SessionTokenUsage | null;
  account: ProviderAccount | null;
  /** The tile counts tokens from the local session index (`tokenUsage`) rather than reading a usage snapshot. */
  countsTokens?: true;
  /** The tile's name when no account names it: a harness sign-in's computer or sanitized snapshot label. */
  name?: string;
  /** Operator-defined name for a machine sign-in chip (`metadata.displayName`). */
  customName?: string;
  /** The small tile face's name when it must lead with what tells the tile apart: a sign-in's own home on a computer
   *  that holds more than one sign-in. The tooltip and the detail keep `name`. */
  faceName?: string;
};

function isExtensionAbsent(
  accounts: ProviderAccountsMap | null,
  profileId?: string,
  providerId?: string,
): boolean {
  if (!accounts) return false;
  if (profileId) {
    const profileRow = accounts.profiles?.[profileId];
    if (profileRow?.extensionStatus === "extension_not_installed") return true;
    const accountRow = accounts.byProfile[profileId];
    if (accountRow?.extensionStatus === "extension_not_installed") return true;
  }
  if (providerId) {
    const norm = providerId.toLowerCase();
    const profileRows = Object.values(accounts.profiles ?? accounts.byProfile).filter(
      (entry) => entry.provider.toLowerCase() === norm,
    );
    if (
      profileRows.length > 0 &&
      profileRows.every((entry) => entry.extensionStatus === "extension_not_installed")
    ) {
      return true;
    }
  }
  return false;
}

function legacyChipModeFor(providerId: string): ProviderHeaderChipMode {
  const norm = providerId.toLowerCase();
  if (norm.includes("ollama") || norm === "xai") return "token-count";
  if (norm === "antigravity") return "sign-in";
  if (
    norm === "anthropic" ||
    norm === "openai-codex" ||
    norm === "openai" ||
    norm === "google-antigravity" ||
    norm === "kimi" ||
    norm === "kimi-code" ||
    norm === "kimi-coding" ||
    norm === "moonshot"
  ) {
    return "usage";
  }
  return "none";
}

function resolveGroupChipMode(
  groupKey: string,
  memberProviderIds: readonly string[],
  accounts: ProviderAccountsMap | null,
): ProviderHeaderChipMode {
  const modes = accounts?.headerChipModes;
  if (modes) {
    // Check explicit manifest-declared modes on any member provider id (or the group key itself).
    const declared: ProviderHeaderChipMode[] = [];
    for (const id of [groupKey, ...memberProviderIds]) {
      const mode = modes[id.toLowerCase()];
      if (mode) declared.push(mode);
    }
    if (declared.includes("usage")) return "usage";
    if (declared.includes("sign-in")) return "sign-in";
    if (declared.includes("token-count")) return "token-count";
    if (declared.includes("none")) return "none";
    // When the gateway sent `headerChipModes`, an undeclared provider defaults to "none" unless
    // it has a live usage snapshot or via account (handled by the caller).
    return "none";
  }
  return legacyChipModeFor(groupKey);
}

type HeaderAccountDisableState = Pick<
  ProviderProfileRow,
  "disabled" | "disabledInRouter" | "routerPaused" | "suspendedByProvider" | "uses" | "via"
>;

/**
 * Did the account's upstream router switch it off (CLIProxyAPI `disabled_upstream`)?
 *
 * A vendor suspension (`suspendedByProvider`) outranks the router's disabled bit
 * (`account-status-badge.tsx`): CLIProxyAPI disables a suspended account too, and
 * that is an involuntary fault the operator still needs to see.
 *
 * When a `usage.status` snapshot is paired with the account (or arrives before
 * `onboard.status`), `status: "disabled"` on a router (`via` / `viaLabel`) snapshot
 * also identifies a router switch-off — except where the account is vendor-suspended,
 * marked "Not used in Arc" (which keeps its own tile state), or carrying a lapsed
 * timed Arc disable that ended by itself.
 */
function isRouterAccountSwitchedOff(
  account: HeaderAccountDisableState | null | undefined,
  snap: Pick<ProviderUsageSnapshot, "status" | "viaLabel"> | null | undefined = null,
): boolean {
  if (account?.suspendedByProvider) return false;
  if (account?.disabledInRouter === true || account?.routerPaused === true) return true;
  if (snap?.status !== "disabled") return false;
  const isRouterAccount = Boolean(account?.via || snap.viaLabel);
  if (!isRouterAccount) return false;
  if (isAccountNotUsedInArc(account?.uses)) return false;
  if (account?.disabled) return false;
  return true;
}

function isAccountHiddenFromHeader(
  account: HeaderAccountDisableState | null | undefined,
  now: number,
  snap: Pick<ProviderUsageSnapshot, "status" | "viaLabel"> | null | undefined = null,
): boolean {
  if (isDisableStanding(account?.disabled, now)) return true;
  return isRouterAccountSwitchedOff(account, snap);
}

/**
 * Build the header status tiles driven by `headerChipMode` (Slice 6C) and live
 * `usage.status` snapshots. No hardcoded provider-ID allowlists:
 * - `cpa-key-billing`: per-key billing meters driven by `usageKind`
 * - `usage`: per-account meters (OAuth/subscription/`via`/profile snapshots) or key-based quota/balance tiles
 * - `token-count`: single 24h token-count indicator (upgrades to per-account meters once a live usage reading succeeds)
 * - `sign-in`: one tile per paired-computer sign-in snapshot (`snap.signIn`)
 * - `none` / `extension_not_installed`: omitted cleanly from the compact header bar.
 *
 * Pure (no hooks) so the per-account fan-out can be unit-tested directly.
 */
export function buildHeaderChips(args: {
  providers: ProviderUsageSnapshot[];
  accounts: ProviderAccountsMap | null;
  /** Optional B-3 router declarations from models.list, for per-family grouping and placeholder tiles. */
  routers?: readonly ModelRouterDeclaration[];
  /** Per-provider 24h session token usage keyed by lowercase provider id (driven by `headerChipMode: "token-count"`). */
  tokenUsageByProvider?: Record<string, SessionTokenUsage | null>;
  /** @deprecated Legacy test/caller compat; prefer `tokenUsageByProvider`. */
  ollamaTokens?: SessionTokenUsage | null;
  /** @deprecated Legacy test/caller compat; prefer `tokenUsageByProvider`. */
  grokTokens?: SessionTokenUsage | null;
  /** Injectable clock: a timed operator disable expires by derivation, so the
   *  filter below needs a "now" the tests can pin. */
  now?: number;
  /** Active project scope (`scopeProjectId` when narrowed to one project; omitted for All projects). */
  projectId?: string;
  /** Optional project agent membership fallback when a `signIn` entry predates `signIn.projectIds`. */
  projectAgentMembership?: Record<string, string[]> | null;
}): HeaderChip[] {
  const {
    providers,
    accounts,
    tokenUsageByProvider,
    ollamaTokens = null,
    grokTokens = null,
    projectId,
    projectAgentMembership,
  } = args;
  const now = args.now ?? Date.now();
  const profileMap = accounts?.profiles ?? accounts?.byProfile ?? {};
  const snapByProfile = new Map<string, ProviderUsageSnapshot>();
  for (const snap of providers) {
    if (snap.profileId) snapByProfile.set(snap.profileId, snap);
  }
  const poolField = (matches: (provider: string) => boolean) => {
    if (!accounts) return {};
    const ids = new Set<string>();
    for (const [id, entry] of Object.entries(profileMap)) {
      if (!matches(entry.provider) || ("type" in entry && entry.type === "machine")) continue;
      if (entry.extensionStatus === "extension_not_installed") continue;
      if (!isAccountHiddenFromHeader(entry, now, snapByProfile.get(id) ?? null)) ids.add(id);
    }
    for (const [prov, list] of Object.entries(accounts.configAccountIds ?? {})) {
      if (matches(prov)) list.forEach((id) => ids.add(id));
    }
    return ids.size > 0 ? { poolMemberIds: [...ids] } : {};
  };

  const allAccountsHiddenFromHeader = (matchesGroup: (provider: string) => boolean): boolean => {
    if (allAccountsOperatorDisabled(accounts, matchesGroup, now)) return true;
    if (!accounts) return false;
    const source = accounts.profiles ? Object.values(accounts.profiles) : Object.values(accounts.byProfile);
    const familyEntries = source.filter(
      (entry) => matchesGroup(entry.provider) && entry.extensionStatus !== "extension_not_installed",
    );
    if (familyEntries.length === 0) return false;
    return familyEntries.every((entry) => {
      const entryId = "id" in entry ? entry.id : entry.profileId;
      const snap = entryId ? (snapByProfile.get(entryId) ?? null) : null;
      return isAccountHiddenFromHeader(entry, now, snap);
    });
  };

  const tokenUsageFor = (groupKey: string, memberIds: readonly string[]): SessionTokenUsage | null => {
    if (tokenUsageByProvider) {
      for (const id of [groupKey, ...memberIds]) {
        const hit = tokenUsageByProvider[id.toLowerCase()];
        if (hit !== undefined) return hit;
      }
    }
    if (groupKey.includes("ollama")) return ollamaTokens;
    if (groupKey === "xai") return grokTokens;
    return null;
  };

  // Filter per-key snapshots against the real onboard.status profile list: drop operator-disabled keys,
  // router-disabled accounts, `extension_not_installed` profiles, and stale snapshots for removed keys.
  const filterVisibleKeySnapshots = (
    snaps: ProviderUsageSnapshot[],
    matchesGroup: (provider: string) => boolean,
  ): ProviderUsageSnapshot[] => {
    if (!accounts) return snaps.filter((snap) => !isRouterAccountSwitchedOff(null, snap));
    const hasProviderProfiles = Object.values(profileMap).some((entry) => matchesGroup(entry.provider));
    return snaps.filter((snap) => {
      if (isExtensionAbsent(accounts, snap.profileId, snap.provider)) return false;
      if (!snap.profileId) return !isRouterAccountSwitchedOff(null, snap);
      const entry = profileMap[snap.profileId];
      if (entry) {
        if (entry.extensionStatus === "extension_not_installed") return false;
        return !isAccountHiddenFromHeader(entry, now, snap);
      }
      return !hasProviderProfiles && !isRouterAccountSwitchedOff(null, snap);
    });
  };

  // Q5 tile keys: a single-key direct provider keeps its family key (e.g. "Player One", "Kimi Code")
  // so held tile order and saved mutes don't move; multiple keys or virtual `via` accounts emit one tile per profileId.
  const makeKeyChips = (
    family: HeaderProviderFamily,
    snaps: ProviderUsageSnapshot[],
    headerChipMode: ProviderHeaderChipMode = "usage",
    fallbackPool: { poolMemberIds?: readonly string[] } = {},
  ): HeaderChip[] => {
    const single = snaps.length === 1;
    const owned = new Set(snaps.map((s) => s.profileId));
    const unclaimed = fallbackPool.poolMemberIds?.filter((id) => !owned.has(id));
    const fallback = unclaimed?.length ? { poolMemberIds: unclaimed } : {};
    const resolvedFamily =
      (typeof family === "string" ? family.trim() : "") ||
      (snaps[0]?.provider ? providerDisplayName(snaps[0].provider) : "") ||
      "Provider";
    return snaps.map((snap, index): HeaderChip => {
      const percents = snap.windows.length ? pickHeaderWindows(servingWindows(snap.windows)) : [];
      const account = snap.profileId ? (accounts?.byProfile[snap.profileId] ?? null) : null;
      const viaLabel = (account?.via?.label ?? snap.viaLabel?.trim()) || undefined;
      const customName = account?.customName?.trim();
      const fallbackName = customName ? undefined : sanitizeTileAccountLabel(snap.accountLabel);
      return {
        key: single && !viaLabel ? resolvedFamily : (snap.profileId ?? `${snap.provider}:${index}`),
        family: resolvedFamily,
        providerId: snap.provider,
        headerChipMode,
        ...(snap.usageKind ? { usageKind: snap.usageKind } : {}),
        ...(viaLabel ? { viaLabel } : {}),
        ...(snap.profileId ? { profileId: snap.profileId } : fallback),
        provider: snap,
        percents,
        max: percents.length > 0 ? Math.max(...percents) : 0,
        tokenUsage: null,
        account,
        ...(fallbackName ? { name: fallbackName } : {}),
      };
    });
  };

  const makeAccountChip = (
    family: HeaderProviderFamily,
    snap: ProviderUsageSnapshot | null,
    account: ProviderAccount | null,
    profileId?: string,
  ): HeaderChip => {
    const percents = snap?.windows.length ? pickHeaderWindows(servingWindows(snap.windows)) : [];
    const viaLabel = (account?.via?.label ?? snap?.viaLabel?.trim()) || undefined;
    const fallbackName =
      !account?.customName?.trim() && !account?.email?.trim()
        ? sanitizeTileAccountLabel(snap?.accountLabel)
        : undefined;
    const providerId = snap?.provider ?? account?.provider;
    return {
      key: profileId ?? snap?.profileId ?? `${family}:${providerId ?? "default"}`,
      family,
      headerChipMode: "usage",
      ...(providerId ? { providerId } : {}),
      ...(viaLabel ? { viaLabel } : {}),
      ...(profileId ?? snap?.profileId ? { profileId: profileId ?? snap?.profileId } : {}),
      provider: snap,
      percents,
      max: percents.length > 0 ? Math.max(...percents) : 0,
      tokenUsage: null,
      account,
      ...(fallbackName ? { name: fallbackName } : {}),
    };
  };

  // 1. `cpa-key-billing` providers (keyed on snapshot.usageKind or manifest usageKind).
  const cpaProvidersHandled = new Set<string>();
  const cpaChips = ((): HeaderChip[] => {
    const byProvider = new Map<string, ProviderUsageSnapshot[]>();
    for (const snap of providers) {
      if (!isCpaKeyBillingUsage(snap)) continue;
      const id = snap.provider.toLowerCase();
      const group = byProvider.get(id) ?? [];
      group.push(snap);
      byProvider.set(id, group);
    }
    const chips: HeaderChip[] = [];
    const emittedProviders = new Set<string>();
    for (const [providerId, snaps] of byProvider) {
      const own = (provider: string) => provider.toLowerCase() === providerId;
      if (isExtensionAbsent(accounts, undefined, providerId)) continue;
      if (accounts && !accounts.providerIds.some(own)) continue;
      if (providerFamilySwitchedOff(accounts, own)) continue;
      if (allAccountsHiddenFromHeader(own)) continue;
      const visible = filterVisibleKeySnapshots(snaps, own);
      if (visible.length === 0) continue;
      emittedProviders.add(providerId);
      cpaProvidersHandled.add(canonicalHeaderGroup(providerId, accounts));
      const family =
        visible.find((snap) => typeof snap.displayName === "string" && snap.displayName.trim())?.displayName.trim() ||
        accounts?.usageKinds?.[providerId]?.displayName?.trim() ||
        headerFamilyLabel(providerId, accounts);
      chips.push(...makeKeyChips(family, visible, "usage", poolField(own)));
    }
    for (const [providerId, meta] of Object.entries(accounts?.usageKinds ?? {})) {
      if (meta.usageKind !== "cpa-key-billing" || emittedProviders.has(providerId)) continue;
      const own = (provider: string) => provider.toLowerCase() === providerId;
      if (isExtensionAbsent(accounts, undefined, providerId)) continue;
      if (!accounts?.providerIds.some(own)) continue;
      if (providerFamilySwitchedOff(accounts, own)) continue;
      if (allAccountsHiddenFromHeader(own)) continue;
      cpaProvidersHandled.add(canonicalHeaderGroup(providerId, accounts));
      const family = meta.displayName?.trim() || headerFamilyLabel(providerId, accounts);
      const liveProfiles = Object.entries(profileMap).filter(
        ([profileId, entry]) =>
          own(entry.provider) &&
          entry.extensionStatus !== "extension_not_installed" &&
          !isAccountHiddenFromHeader(entry, now, snapByProfile.get(profileId) ?? null),
      );
      if (liveProfiles.length > 1) {
        for (const [profileId] of liveProfiles) {
          chips.push({
            key: profileId,
            family,
            providerId,
            usageKind: "cpa-key-billing",
            headerChipMode: "usage",
            profileId,
            provider: null,
            percents: [],
            max: 0,
            tokenUsage: null,
            account: accounts.byProfile[profileId] ?? null,
          });
        }
      } else {
        const singleProfileId = liveProfiles.length === 1 ? liveProfiles[0][0] : undefined;
        chips.push({
          key: family,
          family,
          providerId,
          usageKind: "cpa-key-billing",
          headerChipMode: "usage",
          ...(singleProfileId ? { profileId: singleProfileId } : poolField(own)),
          provider: null,
          percents: [],
          max: 0,
          tokenUsage: null,
          account: singleProfileId ? (accounts.byProfile[singleProfileId] ?? null) : null,
        });
      }
    }
    return chips;
  })();

  // 2. Discover all active provider groups from configured providers, accounts, and live snapshots.
  const groupMembers = new Map<string, Set<string>>();
  const registerProvider = (rawId: string | undefined) => {
    if (!rawId) return;
    const norm = rawId.trim().toLowerCase();
    if (!norm) return;
    const group = canonicalHeaderGroup(norm, accounts);
    const set = groupMembers.get(group) ?? new Set<string>();
    set.add(norm);
    groupMembers.set(group, set);
  };

  for (const id of accounts?.providerIds ?? []) registerProvider(id);
  for (const account of Object.values(accounts?.byProfile ?? {})) {
    if (account.extensionStatus !== "extension_not_installed") registerProvider(account.provider);
  }
  for (const snap of providers) {
    if (!snap.signIn && !isCpaKeyBillingUsage(snap)) registerProvider(snap.provider);
  }

  const buildProfileUsageChips = (
    groupKey: string,
    memberIds: readonly string[],
    groupSnaps: ProviderUsageSnapshot[],
    family: string,
  ): HeaderChip[] => {
    const matchesGroup = (provider: string) =>
      canonicalHeaderGroup(provider, accounts) === groupKey || memberIds.includes(provider.toLowerCase());
    if (providerFamilySwitchedOff(accounts, matchesGroup)) return [];
    if (allAccountsHiddenFromHeader(matchesGroup)) return [];

    if (!accounts) {
      const visibleGroupSnaps = groupSnaps.filter((snap) => !isRouterAccountSwitchedOff(null, snap));
      if (visibleGroupSnaps.length === 0) return [];
      // Single-card key snapshot (no profileId, e.g. Kimi Code/Kimi API without accounts loaded yet).
      if (visibleGroupSnaps.every((s) => !s.profileId)) {
        return makeKeyChips(family, visibleGroupSnaps, "usage");
      }
      return visibleGroupSnaps.map((snap) => makeAccountChip(family, snap, null, snap.profileId));
    }

    const familyAccounts = Object.entries(accounts.byProfile).filter(
      ([, account]) =>
        matchesGroup(account.provider) &&
        account.extensionStatus !== "extension_not_installed" &&
        (account.profileSource === "oauth" ||
          account.accountKind === "subscription" ||
          Boolean(account.via)),
    );
    const liveAccounts = familyAccounts.filter(
      ([profileId, account]) => !isAccountHiddenFromHeader(account, now, snapByProfile.get(profileId) ?? null),
    );
    const configured = accounts.providerIds.some(matchesGroup);
    const visibleSnaps = groupSnaps.filter((snap) => {
      if (isExtensionAbsent(accounts, snap.profileId, snap.provider)) return false;
      const entry = snap.profileId ? (profileMap[snap.profileId] ?? accounts.byProfile[snap.profileId]) : null;
      return !isAccountHiddenFromHeader(entry, now, snap);
    });

    // Profile-backed accounts (OAuth / subscription / via / per-profile usage snapshots).
    if (liveAccounts.length > 0 || familyAccounts.length > 0) {
      const legacySnap =
        liveAccounts.length === 1 ? visibleSnaps.find((snap) => !snap.profileId) : undefined;
      const usedSnaps = new Set<ProviderUsageSnapshot>();
      const emittedProfiles = new Set<string>();
      const chips = liveAccounts.map(([profileId, account]) => {
        const snap = visibleSnaps.find((candidate) => candidate.profileId === profileId) ?? legacySnap ?? null;
        if (snap) usedSnaps.add(snap);
        emittedProfiles.add(profileId);
        return makeAccountChip(family, snap, account, profileId);
      });

      if (configured) {
        for (const snap of visibleSnaps) {
          if (usedSnaps.has(snap)) continue;
          if (snap.profileId) {
            if (emittedProfiles.has(snap.profileId)) continue;
            const profileEntry = profileMap[snap.profileId];
            if (profileEntry) {
              if (
                profileEntry.extensionStatus === "extension_not_installed" ||
                isAccountHiddenFromHeader(profileEntry, now, snap)
              ) {
                continue;
              }
              chips.push(makeAccountChip(family, snap, accounts.byProfile[snap.profileId] ?? null, snap.profileId));
              emittedProfiles.add(snap.profileId);
            } else if (familyAccounts.length === 0) {
              chips.push(makeAccountChip(family, snap, accounts.byProfile[snap.profileId] ?? null, snap.profileId));
              emittedProfiles.add(snap.profileId);
            }
          } else if (familyAccounts.length === 0) {
            const byProv = memberIds.map((id) => accounts.byProvider[id]).find(Boolean) ?? null;
            chips.push(makeAccountChip(family, snap, byProv, undefined));
          }
        }
      }
      return chips;
    }

    // No profile-backed subscription/via accounts: check for key-based usage snapshots or configured key-based usage providers.
    if (!configured) return [];
    const visibleKeySnaps = filterVisibleKeySnapshots(visibleSnaps, matchesGroup);
    if (visibleKeySnaps.length > 0) {
      return makeKeyChips(family, visibleKeySnaps, "usage", poolField(matchesGroup));
    }

    // Before first snapshot arrives: only emit a single-card placeholder when the provider's mode is explicitly
    // key-based usage (declared `headerChipMode: "usage"` with no API-key-only exclusion, or legacy kimi/moonshot).
    const hasOnlyApiKeyProfiles = Object.values(accounts.byProfile).some(
      (account) => matchesGroup(account.provider) && account.profileSource === "api_key",
    );
    const explicitlyUsage = memberIds.some((id) => accounts.headerChipModes?.[id] === "usage");
    const legacyKeyUsage = groupKey === "kimi" || groupKey === "moonshot";
    if ((explicitlyUsage && !hasOnlyApiKeyProfiles) || legacyKeyUsage) {
      return [
        {
          key: family,
          family,
          providerId: memberIds[0] ?? groupKey,
          headerChipMode: "usage",
          ...poolField(matchesGroup),
          provider: null,
          percents: [],
          max: 0,
          tokenUsage: null,
          account: null,
        },
      ];
    }
    return [];
  };

  const buildTokenCountChips = (
    groupKey: string,
    memberIds: readonly string[],
    groupSnaps: ProviderUsageSnapshot[],
    family: string,
  ): HeaderChip[] => {
    const matchesGroup = (provider: string) =>
      canonicalHeaderGroup(provider, accounts) === groupKey || memberIds.includes(provider.toLowerCase());
    if (providerFamilySwitchedOff(accounts, matchesGroup)) return [];
    if (allAccountsHiddenFromHeader(matchesGroup)) return [];

    // If a token-count provider (e.g. xAI with a Grok sign-in) has a live usage reading (`lastSuccessAt`),
    // upgrade to per-account meter tiles; if all metered accounts are off, fall back to the token tile.
    const hasSuccessfulUsageRead = groupSnaps.some(
      (snap) => !snap.signIn && snap.lastSuccessAt !== undefined && !isExtensionAbsent(accounts, snap.profileId, snap.provider),
    );
    if (hasSuccessfulUsageRead) {
      const meters = buildProfileUsageChips(groupKey, memberIds, groupSnaps, family);
      if (meters.length > 0) return meters;
    }

    const configured = (accounts?.providerIds ?? []).some(matchesGroup);
    if (!configured) return [];
    const liveOwn = Object.entries(accounts?.byProfile ?? {}).filter(
      ([profileId, account]) =>
        matchesGroup(account.provider) &&
        account.extensionStatus !== "extension_not_installed" &&
        !isAccountHiddenFromHeader(account, now, snapByProfile.get(profileId) ?? null),
    );
    const [profileId, account] = liveOwn.length === 1 ? liveOwn[0] : [undefined, null];
    return [
      {
        key: family,
        family,
        providerId: account?.provider ?? memberIds[0] ?? groupKey,
        headerChipMode: "token-count",
        ...(profileId ? { profileId } : {}),
        ...poolField(matchesGroup),
        provider: null,
        percents: [0, 0],
        max: 0,
        tokenUsage: tokenUsageFor(groupKey, memberIds),
        account,
        countsTokens: true,
      },
    ];
  };

  // 3. Dispatch each discovered provider group by its `headerChipMode`.
  const usageChips: HeaderChip[] = [];
  const tokenChips: HeaderChip[] = [];

  for (const [groupKey, memberSet] of groupMembers) {
    if (cpaProvidersHandled.has(groupKey)) continue;
    const memberIds = Array.from(memberSet);
    const matchesGroup = (provider: string) =>
      canonicalHeaderGroup(provider, accounts) === groupKey || memberSet.has(provider.toLowerCase());
    const groupSnaps = providers.filter(
      (snap) => !snap.signIn && !isCpaKeyBillingUsage(snap) && matchesGroup(snap.provider),
    );
    const family = headerFamilyLabel(
      groupKey,
      accounts,
      groupSnaps.find((s) => s.displayName)?.displayName,
      memberIds,
    );
    const mode = resolveGroupChipMode(groupKey, memberIds, accounts);

    if (mode === "sign-in") {
      // Handled below from `snap.signIn` entries.
      continue;
    }
    if (mode === "token-count") {
      tokenChips.push(...buildTokenCountChips(groupKey, memberIds, groupSnaps, family));
      continue;
    }
    if (mode === "none") {
      // Even when a provider's base mode is "none" (e.g. API-key-only provider), live `via` accounts or
      // per-profile usage snapshots (with `profileId`) still render their usage tiles.
      const profileSnaps = groupSnaps.filter((snap) => Boolean(snap.profileId));
      const hasViaOrSnap =
        profileSnaps.length > 0 ||
        Object.values(accounts?.byProfile ?? {}).some(
          (account) =>
            matchesGroup(account.provider) &&
            account.extensionStatus !== "extension_not_installed" &&
            Boolean(account.via),
        );
      if (hasViaOrSnap) {
        usageChips.push(...buildProfileUsageChips(groupKey, memberIds, profileSnaps, family));
      }
      continue;
    }
    usageChips.push(...buildProfileUsageChips(groupKey, memberIds, groupSnaps, family));
  }

  // 4. `sign-in` chips: paired-computer machine sign-ins (driven directly by `snap.signIn`).
  const signInMatchesProject = (signIn: NonNullable<ProviderUsageSnapshot["signIn"]>): boolean => {
    if (!projectId) return true;
    if (Array.isArray(signIn.projectIds)) {
      if (signIn.projectIds.length === 0) return projectId === DEFAULT_PROJECT_ID;
      return signIn.projectIds.includes(projectId);
    }
    if (projectAgentMembership != null) {
      if (signIn.agentIds.length === 0) return projectId === DEFAULT_PROJECT_ID;
      return signIn.agentIds.some((agentId) => {
        const linked = projectAgentMembership[agentId];
        if (!linked) return projectId === DEFAULT_PROJECT_ID;
        return linked.includes(projectId);
      });
    }
    return true;
  };

  // A computer can hold several sign-ins, each in a home of its own (`signIn.home`; none is the account's own home).
  // Each one is its own tile: its key carries the home, so no two share a state, a selection or a mute, and the
  // account's own home keeps the key it had before homes, so its saved mutes carry over.
  const signInComputerKey = (snap: ProviderUsageSnapshot) => `${snap.provider.toLowerCase()}:${snap.signIn!.nodeId}`;
  const signInHomesByComputer = new Map<string, Set<string>>();
  for (const snap of providers) {
    if (!snap.signIn) continue;
    const homes = signInHomesByComputer.get(signInComputerKey(snap)) ?? new Set<string>();
    homes.add(snap.signIn.home || "");
    signInHomesByComputer.set(signInComputerKey(snap), homes);
  }

  const signInChips: HeaderChip[] = providers
    .filter((snap) => {
      if (!snap.signIn) return false;
      const id = snap.provider.toLowerCase();
      const accountEntry = snap.profileId ? (profileMap[snap.profileId] ?? accounts?.byProfile[snap.profileId]) : undefined;
      const accountProviderId = accountEntry?.provider?.toLowerCase();
      if (isExtensionAbsent(accounts, snap.profileId, id)) return false;
      if (accountProviderId && isExtensionAbsent(accounts, snap.profileId, accountProviderId)) return false;
      if (accounts?.headerChipModes?.[id] === "none") return false;
      if (accountProviderId && accounts?.headerChipModes?.[accountProviderId] === "none") return false;
      const own = (provider: string) => {
        const lower = provider.toLowerCase();
        return lower === id || (accountProviderId !== undefined && lower === accountProviderId);
      };
      if (providerFamilySwitchedOff(accounts, own)) return false;
      if (isAccountHiddenFromHeader(accountEntry, now, snap)) return false;
      if (!signInMatchesProject(snap.signIn)) return false;
      return true;
    })
    .map((snap): HeaderChip => {
      const percents = snap.windows.length ? pickHeaderWindows(servingWindows(snap.windows)) : [];
      const family = headerFamilyLabel(snap.provider, accounts, snap.displayName);
      const { nodeId, computerName } = snap.signIn!;
      const home = snap.signIn!.home || undefined;
      const accountEntry = snap.profileId
        ? (profileMap[snap.profileId] ?? accounts?.byProfile[snap.profileId])
        : undefined;
      const customName = sanitizeTileAccountLabel(snap.signIn!.customName ?? accountEntry?.customName);
      // Named by its operator-set display name, else its computer. Where the computer holds more than one sign-in,
      // an unnamed home of its own is named as the Machines tab names it, and leads on the small face.
      const namesHome = home !== undefined && (signInHomesByComputer.get(signInComputerKey(snap))?.size ?? 0) > 1;
      const defaultName = namesHome ? `${computerName} (~/${home})` : computerName;
      return {
        key: home ? `${snap.provider}:${nodeId}~${home}` : `${snap.provider}:${nodeId}`,
        family,
        providerId: snap.provider,
        headerChipMode: "sign-in",
        provider: snap,
        percents,
        max: percents.length > 0 ? Math.max(...percents) : 0,
        tokenUsage: null,
        account: null,
        name: customName ?? defaultName,
        ...(customName ? { customName } : namesHome ? { faceName: `~/${home} · ${computerName}` } : {}),
      };
    });

  return [...cpaChips, ...usageChips, ...tokenChips, ...signInChips];
}

export function headerChipPoolIds(chip: HeaderChip): readonly string[] {
  const own = chip.profileId ?? (chip.provider?.signIn ? chip.provider.profileId : undefined);
  const list = chip.poolMemberIds;
  if (!list?.length) return own ? [own] : [];
  return own && !list.includes(own) ? [own, ...list] : list;
}

/**
 * The provider id a chip belongs to, for ordering only.
 *
 * Deliberately separate from `providerStatusId`, which answers a different
 * question (which vendor status page to link to) and would start offering one
 * for Ollama if this were folded into it.
 */
export function headerChipProviderId(chip: HeaderChip): string | undefined {
  const direct = chip.provider?.provider ?? chip.account?.provider ?? chip.providerId;
  if (direct) return direct.toLowerCase();
  const familyKey = typeof chip.family === "string" ? chip.family.trim().toLowerCase() : "";
  return familyKey ? FALLBACK_FAMILY_TO_PROVIDER[familyKey] : undefined;
}

/**
 * Legacy mute keys for tiles whose `chip.key` comes from the shown provider
 * name (`family`): maps the tile's raw provider id (or `<id>:<id>` for a
 * profile-less account chip) to its current `chip.key`, skipping any key that
 * is itself an active tile's key. Used to carry over saved alert mutes when a
 * provider gains a display name.
 */
export function legacyHeaderChipMuteKeys(chips: readonly HeaderChip[]): Record<string, string> {
  const activeKeys = new Set(chips.map((chip) => chip.key));
  const aliases: Record<string, string> = {};
  for (const chip of chips) {
    const providerId = headerChipProviderId(chip);
    const rawProvider = chip.provider?.provider ?? chip.account?.provider ?? chip.providerId;
    const candidates = new Set<string>();
    if (providerId) candidates.add(providerId);
    if (rawProvider?.trim()) candidates.add(rawProvider.trim());
    for (const id of candidates) {
      if (chip.key === chip.family && id !== chip.key && !activeKeys.has(id)) {
        aliases[id] = chip.key;
      } else if (
        chip.key === `${chip.family}:${id}` &&
        chip.family !== id &&
        !activeKeys.has(`${id}:${id}`)
      ) {
        aliases[`${id}:${id}`] = chip.key;
      }
    }
  }
  return aliases;
}

/**
 * Put the header's provider tabs in the operator's own order.
 *
 * When Default Pool carries an explicit flat `accountOrder` (D-1203: direct and
 * `via` accounts interleaved in one priority list), chips whose `profileId` is
 * in that list sort FIRST in exact Default Pool priority order. Chips without a
 * `profileId` or not listed in Default Pool fall back to the legacy
 * `(providerOrder, accountOrder)` ranking, then their built-in sequence.
 *
 * An empty or absent order (older runtime, stores unavailable) leaves the
 * built-in sequence alone rather than shuffling toward some default.
 */
export function sortHeaderChipsByProviderOrder(
  chips: HeaderChip[],
  providerOrder: readonly string[],
  accountOrder: Record<string, string[]> = {},
  defaultPoolOrder: readonly string[] = [],
): HeaderChip[] {
  const hasPoolOrder = defaultPoolOrder.length > 0;
  const hasAccountOrder = Object.keys(accountOrder).length > 0;
  if (!hasPoolOrder && providerOrder.length === 0 && !hasAccountOrder) return chips;
  const poolRank = new Map<string, number>();
  defaultPoolOrder.forEach((profileId, index) => {
    if (!poolRank.has(profileId)) poolRank.set(profileId, index);
  });
  const max = Number.MAX_SAFE_INTEGER;
  const poolRankOf = (chip: HeaderChip): number =>
    headerChipPoolIds(chip).reduce((best, id) => Math.min(best, poolRank.get(id) ?? best), max);
  const rank = new Map(providerOrder.map((id, index) => [id.toLowerCase(), index]));
  const rankOf = (chip: HeaderChip): number => {
    const id = headerChipProviderId(chip);
    const found = id === undefined ? undefined : rank.get(id);
    // Anything the operator has not ranked sorts after everything they have,
    // which is what the Accounts page does with the same list.
    return found ?? providerOrder.length;
  };
  const accountRankOf = (chip: HeaderChip): number => {
    const providerId = headerChipProviderId(chip);
    const order = providerId === undefined ? undefined : accountOrder[providerId];
    if (!order || !chip.profileId) return Number.MAX_SAFE_INTEGER;
    const index = order.indexOf(chip.profileId);
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };
  return chips
    .map((chip, index) => ({ chip, index }))
    .sort((a, b) =>
      poolRankOf(a.chip) - poolRankOf(b.chip)
      || rankOf(a.chip) - rankOf(b.chip)
      || accountRankOf(a.chip) - accountRankOf(b.chip)
      || a.index - b.index)
    .map((entry) => entry.chip);
}

export type HeaderStatusTab = {
  value: string;
  /** What the tile and the detail call the account, by the one rule (`accountDisplayName`): its name, else its
   *  email, else the provider's ("Claude 2" when the family repeats, so several nameless Claude tiles can be told apart). */
  label: string;
  /** The small tile face's name where it differs from `label` (the chip's `faceName`); the face shows `label` otherwise. */
  faceLabel?: string;
  /** True when `label` is an operator-defined name: the tile widens so the whole name fits without truncation. */
  hasCustomName?: boolean;
  /** The provider and the account in one line ("Claude: work@example.com"), the tile's tooltip. */
  title: string;
  chip: HeaderChip;
};

/** The background-services tab. Not a provider, so it is not built from a chip
 *  and carries no mute control: there is nothing about it to alert on. */
export const BACKGROUND_STATUS_TAB_VALUE = "background";

/** A tile's floor (B61): room for "Signed out" and "back in 12m 05s". Tiles share any spare width equally and never
 *  shrink below this; a longer name is cut with an ellipsis. */
export const STATUS_TAB_WIDTH_PX = 96;
export const STATUS_TAB_GAP_PX = 2;

/** Repeated provider families keep one tab per account, with a short numeric
 * suffix so no account disappears into an aggregate. */
export function buildHeaderStatusTabs(chips: HeaderChip[]): HeaderStatusTab[] {
  const totals = new Map<HeaderChip["family"], number>();
  for (const chip of chips) {
    const family = safeChipFamily(chip);
    totals.set(family, (totals.get(family) ?? 0) + 1);
  }

  const seen = new Map<HeaderChip["family"], number>();
  return chips.map((chip): HeaderStatusTab => {
    const family = safeChipFamily(chip);
    const index = (seen.get(family) ?? 0) + 1;
    seen.set(family, index);
    const repeated = (totals.get(family) ?? 0) > 1;
    const customName = sanitizeTileAccountLabel(chip.account?.customName ?? chip.customName);
    const cleanName = sanitizeTileAccountLabel(chip.name);
    const cleanEmail = sanitizeTileAccountLabel(chip.account?.email);
    // The account's name by the one rule: its name, else its email, else the provider's (told apart by a number
    // when the family repeats). Tile faces stay clean with zero `via CLIProxyAPI` clutter or raw `via:` ids.
    const label = accountDisplayName({
      accountName: customName || cleanName,
      email: cleanEmail,
      providerName: repeated ? `${family} ${index}` : family,
    });
    const identity =
      customName ?? cleanEmail ?? chip.account?.planLabel ?? cleanName;
    const isDirectAccount = Boolean(
      !chip.viaLabel && (chip.profileId || chip.account) && !chip.provider?.signIn,
    );
    const transport = chip.viaLabel
      ? `via ${chip.viaLabel}`
      : isDirectAccount
        ? "Direct"
        : undefined;
    const signIn = chip.provider?.signIn;
    const signInPlace =
      signIn && customName
        ? signIn.home
          ? `${signIn.computerName} (~/${signIn.home})`
          : signIn.computerName
        : undefined;
    const signInEmail = sanitizeTileAccountLabel(signIn?.email);
    const title = [
      identity && identity.toLowerCase() !== family.toLowerCase() ? identity : undefined,
      signInPlace,
      signInEmail && signInEmail.toLowerCase() !== identity?.toLowerCase() ? signInEmail : undefined,
      family,
      transport,
    ]
      .filter((part): part is string => Boolean(part))
      .join(" · ");
    const faceLabel = customName ? undefined : sanitizeTileAccountLabel(chip.faceName);
    return {
      value: `provider:${chip.key}`,
      label,
      ...(faceLabel ? { faceLabel } : {}),
      ...(customName ? { hasCustomName: true } : {}),
      title,
      chip,
    };
  });
}

export type ResolvedHeaderProviderAlert =
  | { kind: "issue"; issue: NonNullable<ProviderUsageSnapshot["issue"]> }
  | { kind: "error"; error: string }
  | { kind: "cooldown"; cooldown: ProviderAccountCooldown }
  | { kind: "usage" };

/** Resolve one account's overlapping status feeds into one operator action.
 * A rate-limit issue and its matching usage cooldown are the same incident, so
 * the cooldown panel owns that state. Credential and other actionable failures
 * remain distinct and take precedence over a simultaneous cooldown. */
export function resolveHeaderProviderAlert(
  chip: HeaderChip,
  cooled: ProviderAccountCooldown | null,
  healthIssue: ProviderAccountIssue | null = null,
): ResolvedHeaderProviderAlert | null {
  const usageIssue = chip.provider ? providerUsageAccountIssue(chip.provider) : null;
  // Router-owned health is the current local account state. The external usage
  // snapshot is slower and may still describe the credential before a repair.
  const issue = healthIssue ?? usageIssue;

  if (issue && !(cooled && issue.reason === "rate_limit")) {
    return { kind: "issue", issue };
  }

  // A snapshot's own non-serving status (`status` or `signIn.status`) stays apart from transient refresh
  // issues so a stale read carrying `refreshIssue` never masks Signed out or Error into Idle or Not reported yet.
  const snapshotStatus = chip.provider?.status;
  if (snapshotStatus === "needs-sign-in") {
    return { kind: "error", error: "Signed out" };
  }
  const acct = chip.account;
  if (acct?.routerSignInFailed && !acct.routerDown && !acct.disabledInRouter && !acct.routerPaused && !acct.suspendedByProvider) {
    return { kind: "error", error: "Signed out" };
  }
  if (snapshotStatus === "error") {
    return { kind: "error", error: chip.provider?.error?.trim() || "Account unavailable" };
  }
  const signInStatus = chip.provider?.signIn?.status;
  if (signInStatus === "expired") {
    return { kind: "error", error: "Signed out" };
  }
  if (signInStatus === "needs-verifying") {
    return { kind: "error", error: "Needs verifying" };
  }

  // New snapshots separate refresh failures from account health. Ignore the
  // duplicated legacy error when refreshIssue says this is only a stale read.
  const providerError = chip.provider?.refreshIssue ? null : chip.provider?.error?.trim();
  if (providerError && !issue) {
    return { kind: "error", error: providerError };
  }

  if (cooled) {
    return { kind: "cooldown", cooldown: cooled };
  }

  if (issue) {
    return { kind: "issue", issue };
  }

  if (chip.provider?.limitsReached === true || chip.max >= 85) {
    return { kind: "usage" };
  }

  return null;
}

/** A stable alert signature. Usage percentage ticks stay in the same red state;
 * recovery or a newly resolved operator action produces a different state. */
export function headerChipAlertStateKey(
  chip: HeaderChip,
  cooled: ProviderAccountCooldown | null,
  healthIssue: ProviderAccountIssue | null = null,
): string | null {
  const alert = resolveHeaderProviderAlert(chip, cooled, healthIssue);
  if (!alert) return null;
  if (alert.kind === "issue") return `issue:${alert.issue.reason}:${alert.issue.title}`;
  if (alert.kind === "error") return `error:${alert.error}`;
  if (alert.kind === "cooldown") {
    return `cooldown:${alert.cooldown.reason}:${alert.cooldown.until}`;
  }
  return "usage:red";
}

/** A provider alert is an error, active account cooldown, or usage at 85%+. */
export function headerChipHasAlert(
  chip: HeaderChip,
  cooled: ProviderAccountCooldown | null,
  healthIssue: ProviderAccountIssue | null = null,
): boolean {
  return headerChipAlertStateKey(chip, cooled, healthIssue) !== null;
}

/**
 * The one freshness line for the whole status panel, shown in its footer beside
 * the refresh control instead of repeated under every tab's meters.
 *
 * The active provider's own reading wins, because it carries the retry schedule
 * ("Updated 5m ago · retrying in 2m") -- the part an operator staring at a stale
 * meter actually needs. Indicators with no usage snapshot of their own (Ollama,
 * an xAI API key's Grok tile, background services) fall back to when the usage
 * sweep last ran, which is the only reading that exists for them.
 *
 * Deliberately blind to whether a refresh is in flight. Letting it through
 * swapped the label to "... · refreshing" and back inside a few hundred
 * milliseconds, and since the string changes width the whole row twitched --
 * an operator pressing refresh read it as a blink. The spinning icon beside it
 * already says a request is out, and it says so without moving anything.
 */
export function headerStatusFreshness(
  chip: HeaderChip | null,
  fallbackUpdatedAt: number | undefined,
  now: number,
): string | null {
  const provider = chip?.provider;
  if (provider) {
    return formatProviderUsageFreshness(
      provider.refreshing ? { ...provider, refreshing: false } : provider,
      fallbackUpdatedAt,
      now,
    );
  }
  return fallbackUpdatedAt !== undefined && Number.isFinite(fallbackUpdatedAt)
    ? `Updated ${formatDurationSpan(now - fallbackUpdatedAt, "elapsed")} ago`
    : null;
}
