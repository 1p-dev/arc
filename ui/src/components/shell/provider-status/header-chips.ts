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
import { allAccountsOperatorDisabled, isDisableStanding, providerFamilySwitchedOff } from "@/gateway/providerAccounts";
import type { ModelRouterDeclaration } from "@/monitors/hooks";
import { formatDurationSpan } from "@/lib/duration";
import { accountDisplayName } from "@/lib/accountName";
import { providerDisplayName } from "@/lib/provider-display";
import { routerAccountLogoId, routerPlanName } from "@/lib/routerDerivedAccount";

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

/** Map a header dropdown name to the runtime provider id its account lives
 *  under. Uses the same name matchers as the baseline merge above, so it works
 *  whether the live label is "Claude"/"Anthropic" or "ChatGPT"/"Codex". */
function accountForDropdown(
  name: string,
  accounts: Record<string, ProviderAccount> | null,
): ProviderAccount | null {
  if (!accounts) return null;
  if (/claude|anthrop/i.test(name)) return accounts["anthropic"] ?? null;
  if (/chatgpt|openai|codex|gpt/i.test(name)) return accounts["openai-codex"] ?? null;
  return null;
}

type KnownHeaderProviderFamily =
  | "Claude"
  | "ChatGPT"
  | "Kimi Code"
  | "Kimi API"
  | "Ollama"
  | "Grok"
  | "Google"
  /** A router reporting the accounts behind it (CLIProxyAPI): one tile per router, named by the router. */
  | "Router";

/** Known families plus any `usageKind`-driven provider's own `displayName` (e.g. `cpa-key-billing`). */
type HeaderProviderFamily = KnownHeaderProviderFamily | (string & {});

/** Provider ids (runtime provider strings) that back each header meter chip. */
const CHIP_PROVIDER_IDS: Partial<Record<KnownHeaderProviderFamily, string[]>> = {
  Claude: ["anthropic"],
  ChatGPT: ["openai-codex", "openai"],
  "Kimi Code": ["kimi", "kimi-code", "kimi-coding"],
  "Kimi API": ["moonshot"],
  // An xAI sign-in reports its usage; an xAI API key does not (see buildHeaderChips).
  Grok: ["xai"],
  // An Antigravity CLI sign-in on a paired computer, one tile each (see buildHeaderChips).
  Google: ["antigravity"],
};

function chipProviderIds(family: HeaderProviderFamily): string[] | undefined {
  return Object.hasOwn(CHIP_PROVIDER_IDS, family)
    ? CHIP_PROVIDER_IDS[family as KnownHeaderProviderFamily]
    : undefined;
}

/**
 * Does this tile's provider supply usage: a usage reader in the runtime (`UsageProviderId`,
 * runtime/src/infra/provider-usage.types.ts) reporting its limits or balance? True for every family above and every
 * `usageKind`-driven snapshot, whose tiles read a usage snapshot whether or not a figure has arrived yet. False for a
 * tile that counts tokens from the local session index instead: Ollama always, and Grok while no xAI sign-in has a
 * usage reading.
 */
export function headerChipSuppliesUsage(
  chip: Pick<HeaderChip, "family" | "countsTokens"> & {
    provider?: ProviderUsageSnapshot | null;
    usageKind?: ProviderUsageSnapshot["usageKind"];
  },
): boolean {
  return (
    !chip.countsTokens &&
    (chip.family === "Router" ||
      chip.usageKind === "router-accounts" ||
      chip.usageKind === "cpa-key-billing" ||
      isRouterUsage(chip.provider) ||
      isCpaKeyBillingUsage(chip.provider) ||
      chipProviderIds(chip.family) !== undefined)
  );
}

/** A router's usage snapshot: its tile follows its pools, and its detail lists the accounts behind it. */
export function isRouterUsage(snapshot: ProviderUsageSnapshot | null | undefined): boolean {
  return snapshot?.usageKind === "router-accounts";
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

function routerAccountFamilyLabel(type: string | undefined): string | undefined {
  const kind = type?.trim().toLowerCase();
  if (!kind) return undefined;
  if (kind.startsWith("claude") || kind.startsWith("anthropic")) return "Claude Code";
  if (kind.startsWith("codex") || kind.startsWith("openai")) return "Codex";
  if (kind === "antigravity") return "Antigravity";
  if (kind.startsWith("gemini") || kind.startsWith("vertex") || kind.startsWith("google")) return "Gemini";
  if (kind.startsWith("xai") || kind.startsWith("grok")) return "Grok";
  if (kind.startsWith("kimi") || kind.startsWith("moonshot")) return "Kimi";
  return undefined;
}

function hasRouterSnapshotFailure(snap: ProviderUsageSnapshot | null | undefined): boolean {
  return Boolean(snap && (snap.error || snap.issue || snap.refreshIssue));
}

/** A chip's pause: its account's cooldown, an external pause carried by the snapshot (a harness's own sign-in
 *  resting, or a cooling router account), or an active router-side cooldown from `onboard.status`. Router-side and
 *  harness pauses have no profileId, so nothing offers to clear them. */
export function chipCooldown(
  cooldowns: Record<string, ProviderAccountCooldown>,
  chip: HeaderChip,
  now: number = Date.now(),
): ProviderAccountCooldown | null {
  const own = cooldownForChip(cooldowns, chip.profileId);
  if (own) return own;
  const resting = chip.provider?.resting;
  if (resting) {
    return {
      profileId: "",
      provider: chip.provider!.provider,
      label: chip.name ?? chip.family,
      until: resting.until,
      reason: resting.reason,
    };
  }
  const routerRetryAt = chip.routerAccount?.retryAt ?? chip.account?.routerAccount?.retryAt;
  if (typeof routerRetryAt === "number" && routerRetryAt > now) {
    const quotaBlocked = chip.routerAccount?.quotaBlocked ?? chip.account?.routerAccount?.quotaBlocked;
    const unavailable = chip.routerAccount?.unavailable ?? chip.account?.routerAccount?.unavailable;
    return {
      profileId: "",
      provider: chip.providerId ?? chip.account?.provider ?? chip.provider?.provider ?? "cliproxy",
      label: chip.name ?? chip.family,
      until: routerRetryAt,
      reason: quotaBlocked ? "rate_limit" : unavailable ? "router_unavailable" : "overloaded",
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

/** Metadata for one per-account tile derived from a router (`cliproxy:<prefix>`, D-1201). */
export type RouterAccountChipMeta = {
  /** Router-side prefix (`"a1"`, `"d2"`). */
  prefix: string;
  /** Router credential type (`"claude"`, `"codex"`, `"antigravity"`, `"xai"`, ...). */
  type?: string;
  /** Upstream company (`"anthropic"`, `"openai"`, `"google"`, `"xai"`, `"kimi"`), for its brand glyph. */
  company?: string;
  /** Display name of the router serving this account ("CLIProxyAPI"), shown in the detail header. */
  routerLabel: string;
  /** Upstream family label when known ("Claude Code", "Codex", "Antigravity", "Grok", "Kimi"). */
  familyLabel?: string;
  /** Marketed plan name ("Claude Max", "ChatGPT Plus", or router plan string), matching Accounts. */
  planName?: string;
  /** The router marked this account unavailable (from onboard.status). */
  unavailable?: true;
  /** The router marked this account blocked on quota (from onboard.status). */
  quotaBlocked?: true;
  /** When the router will try this account again (epoch ms, from onboard.status). */
  retryAt?: number;
};

export type HeaderChip = {
  key: string;
  /** Provider-family name -- drives the glyph, status link and cooldown lookup. */
  family: HeaderProviderFamily;
  /** Provider id for usageKind-driven placeholder tiles before a usage snapshot arrives. */
  providerId?: string;
  /** Usage kind carried onto placeholder tiles before a usage snapshot arrives. */
  usageKind?: ProviderUsageSnapshot["usageKind"];
  /** Present on a per-account router-derived tile (`cliproxy:<prefix>` via CLIProxyAPI). */
  routerAccount?: RouterAccountChipMeta;
  profileId?: string;
  provider: ProviderUsageSnapshot | null;
  percents: number[];
  max: number;
  tokenUsage: SessionTokenUsage | null;
  account: ProviderAccount | null;
  /** The tile counts tokens from the local session index (`tokenUsage`) rather than reading a usage snapshot. */
  countsTokens?: true;
  /** The tile's name when no account names it: a harness sign-in's computer or router account label. */
  name?: string;
};

/**
 * Build the header usage chips: one per connected account for the OAuth
 * subscription families (Claude / ChatGPT), plus provider-wide Kimi Code and
 * Kimi API indicators. The runtime emits one OAuth usage
 * snapshot per account, each carrying a `profileId`. Each becomes a chip; the
 * chips are deliberately unlabelled (the account is shown in the dropdown), so
 * multiple accounts of one provider read as a tight cluster of usage numbers.
 * The cheap account projection owns immediate add/remove topology. An OAuth
 * subscription without a usage snapshot still gets a neutral placeholder until
 * the single rate-limit-sensitive usage read completes. Kimi Code is an
 * API-key-authenticated subscription meter; Kimi API is a pay-as-you-go balance.
 * Ollama stays a single token-aggregate chip, and so does Grok until an xAI
 * sign-in has a usage reading: then each sign-in is a meter chip like Claude's.
 *
 * Pure (no hooks) so the per-account fan-out can be unit-tested directly.
 */
export function buildHeaderChips(args: {
  providers: ProviderUsageSnapshot[];
  accounts: ProviderAccountsMap | null;
  /** Optional B-3 router declarations from models.list, for per-family grouping and placeholder tiles. */
  routers?: readonly ModelRouterDeclaration[];
  ollamaTokens: SessionTokenUsage | null;
  grokTokens: SessionTokenUsage | null;
  /** Injectable clock: a timed operator disable expires by derivation, so the
   *  filter below needs a "now" the tests can pin. */
  now?: number;
}): HeaderChip[] {
  const { providers, accounts, ollamaTokens, grokTokens } = args;
  const now = args.now ?? Date.now();

  const familyChips = (family: "Claude" | "ChatGPT" | "Grok"): HeaderChip[] => {
    const ids = CHIP_PROVIDER_IDS[family] ?? [];
    const matchesFamily = (provider: string) => ids.includes(provider.toLowerCase());
    // Two shapes of operator intent, both hiding: the whole provider switched
    // off, or every one of its accounts switched off individually.
    if (providerFamilySwitchedOff(accounts, matchesFamily)) return [];
    if (allAccountsOperatorDisabled(accounts, matchesFamily, now)) return [];
    const snaps = providers.filter((provider) => matchesFamily(provider.provider));
    const makeChip = (
      snap: ProviderUsageSnapshot | null,
      account: ProviderAccount | null,
      profileId?: string,
    ): HeaderChip => {
      const percents = snap?.windows.length ? pickHeaderWindows(snap.windows) : [];
      return {
        key: profileId ?? snap?.profileId ?? `${family}:${snap?.provider ?? account?.provider}`,
        family,
        profileId: profileId ?? snap?.profileId,
        provider: snap,
        percents,
        max: percents.length > 0 ? Math.max(...percents) : 0,
        tokenUsage: null,
        account,
      };
    };

    if (!accounts) {
      return snaps.map((snap) => makeChip(snap, null, snap.profileId));
    }

    const familyAccounts = Object.entries(accounts.byProfile).filter(
      ([, account]) => account.profileSource === "oauth" && matchesFamily(account.provider),
    );
    // One chip per account, so the operator's intent has to be read per
    // account too. The all-accounts check above only fires when EVERY account
    // of the family is off, which a family spanning two provider ids rarely is
    // -- one live `openai` key kept both switched-off `openai-codex` chips on
    // screen. An account switched off can serve nothing, so its own chip goes.
    const liveAccounts = familyAccounts.filter(
      ([, account]) => !isDisableStanding(account.disabled, now),
    );
    const configured = accounts.providerIds.some(matchesFamily);

    // Some older runtime snapshots had no profileId. When exactly one account
    // exists, attach that legacy snapshot to it instead of rendering a duplicate.
    const legacySnap =
      liveAccounts.length === 1 ? snaps.find((snap) => !snap.profileId) : undefined;
    const usedSnaps = new Set<ProviderUsageSnapshot>();
    const chips = liveAccounts.map(([profileId, account]) => {
      const snap = snaps.find((candidate) => candidate.profileId === profileId) ?? legacySnap ?? null;
      if (snap) usedSnaps.add(snap);
      return makeChip(snap, account, profileId);
    });

    // A configured key-based profile may have no account identity row. Preserve
    // its usage snapshot. Once account rows exist for this family they are the
    // authority, so unmatched stale profile snapshots are dropped immediately.
    if (familyAccounts.length === 0 && configured) {  // deliberately not liveAccounts
      for (const snap of snaps) {
        if (!usedSnaps.has(snap)) {
          chips.push(
            makeChip(
              snap,
              snap.profileId
                ? (accounts.byProfile[snap.profileId] ?? null)
                : accountForDropdown(family, accounts.byProvider),
              snap.profileId,
            ),
          );
        }
      }
    }

    return chips;
  };

  // Filter per-key snapshots against the real onboard.status profile list (`accounts.profiles`, falling back to
  // `accounts.byProfile` for hand-built test fixtures that omit `profiles`): drop operator-disabled keys (named or
  // unnamed) and stale snapshots for removed keys, without hiding an unnamed live key just because a sibling is named.
  const filterVisibleKeySnapshots = (
    snaps: ProviderUsageSnapshot[],
    matchesProvider: (provider: string) => boolean,
  ): ProviderUsageSnapshot[] => {
    if (!accounts) return snaps;
    const profileMap = accounts.profiles ?? accounts.byProfile;
    const hasProviderProfiles = Object.values(profileMap).some((entry) => matchesProvider(entry.provider));
    return snaps.filter((snap) => {
      if (!snap.profileId) return true;
      const entry = profileMap[snap.profileId];
      if (entry) return !isDisableStanding(entry.disabled, now);
      return !hasProviderProfiles;
    });
  };

  // Q5 tile keys: a single-key provider keeps its family key (e.g. "Player One", "Kimi Code")
  // so held tile order and saved mutes don't move; multiple keys emit one tile per profileId.
  const makeKeyChips = (family: HeaderProviderFamily, snaps: ProviderUsageSnapshot[]): HeaderChip[] => {
    const single = snaps.length === 1;
    return snaps.map((snap, index): HeaderChip => {
      const percents = snap.windows.length ? pickHeaderWindows(snap.windows) : [];
      const account = snap.profileId ? (accounts?.byProfile[snap.profileId] ?? null) : null;
      const customName = account?.customName?.trim();
      const fallbackName = customName ? undefined : snap.accountLabel?.trim() || undefined;
      return {
        key: single ? family : (snap.profileId ?? `${snap.provider}:${index}`),
        family,
        providerId: snap.provider,
        ...(snap.usageKind ? { usageKind: snap.usageKind } : {}),
        ...(snap.profileId ? { profileId: snap.profileId } : {}),
        provider: snap,
        percents,
        max: percents.length > 0 ? Math.max(...percents) : 0,
        tokenUsage: null,
        account,
        ...(fallbackName ? { name: fallbackName } : {}),
      };
    });
  };

  // A provider billed per key via cpa-key-billing (e.g. Player One Provider): keyed on
  // `snapshot.usageKind === "cpa-key-billing"` (and, before `usage.status` answers, on the
  // manifest-declared `usageKind` carried on `onboard.status`), never on a hardcoded family name or provider id.
  const cpaKeyBillingChips = (): HeaderChip[] => {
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
      if (accounts && !accounts.providerIds.some(own)) continue;
      if (providerFamilySwitchedOff(accounts, own)) continue;
      if (allAccountsOperatorDisabled(accounts, own, now)) continue;
      const visible = filterVisibleKeySnapshots(snaps, own);
      if (visible.length === 0) continue;
      emittedProviders.add(providerId);
      chips.push(...makeKeyChips(visible[0].displayName, visible));
    }
    // Before `usage.status` first answers (or when it fails), keep a placeholder tile for any configured,
    // enabled provider whose manifest declared `usageKind: "cpa-key-billing"` on `onboard.status`, as Kimi has.
    for (const [providerId, meta] of Object.entries(accounts?.usageKinds ?? {})) {
      if (meta.usageKind !== "cpa-key-billing" || emittedProviders.has(providerId)) continue;
      const own = (provider: string) => provider.toLowerCase() === providerId;
      if (!accounts?.providerIds.some(own)) continue;
      if (providerFamilySwitchedOff(accounts, own)) continue;
      if (allAccountsOperatorDisabled(accounts, own, now)) continue;
      const profileMap = accounts.profiles ?? accounts.byProfile;
      const liveProfiles = Object.entries(profileMap).filter(
        ([, entry]) => own(entry.provider) && !isDisableStanding(entry.disabled, now),
      );
      if (liveProfiles.length > 1) {
        for (const [profileId] of liveProfiles) {
          chips.push({
            key: profileId,
            family: meta.displayName,
            providerId,
            usageKind: "cpa-key-billing",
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
          key: meta.displayName,
          family: meta.displayName,
          providerId,
          usageKind: "cpa-key-billing",
          ...(singleProfileId ? { profileId: singleProfileId } : {}),
          provider: null,
          percents: [],
          max: 0,
          tokenUsage: null,
          account: singleProfileId ? (accounts.byProfile[singleProfileId] ?? null) : null,
        });
      }
    }
    return chips;
  };

  const singleCardChip = (family: "Kimi Code" | "Kimi API"): HeaderChip[] => {
    const ids = CHIP_PROVIDER_IDS[family] ?? [];
    const matchesFamily = (provider: string) => ids.includes(provider.toLowerCase());
    const snaps = providers.filter((provider) => matchesFamily(provider.provider));
    const configured = (accounts?.providerIds ?? []).some(matchesFamily);
    // Once onboard.status is available it is authoritative. Do not keep a
    // removed provider visible from a stale usage snapshot.
    if ((accounts && !configured) || (!accounts && snaps.length === 0)) {
      return [];
    }
    if (providerFamilySwitchedOff(accounts, matchesFamily)) {
      return [];
    }
    if (allAccountsOperatorDisabled(accounts, matchesFamily, now)) {
      return [];
    }
    const visible = filterVisibleKeySnapshots(snaps, matchesFamily);
    if (visible.length > 0) {
      return makeKeyChips(family, visible);
    }
    return [
      {
        key: family,
        family,
        provider: null,
        percents: [],
        max: 0,
        tokenUsage: null,
        account: null,
      },
    ];
  };

  // Ollama / Grok have no rate-limit windows like Claude/ChatGPT. They show as a
  // standing indicator (the 24h token count, or idle) -- NOT gated on recent
  // activity -- but ONLY where the provider is actually configured on this
  // instance. "Configured" is matched by the same substring the chip's token
  // aggregate uses (so `cloud-ollama` counts for Ollama, `xai` for Grok), against
  // the configured provider ids from onboard.status. Otherwise the chip would
  // wrongly appear on instances that never set the provider up. When the
  // provider has exactly one account (an xAI sign-in, a named Ollama
  // connection), the chip carries it, so its tile is named by the one rule
  // and its cooldowns and health read against that account.
  const tokenChip = (
    family: "Ollama" | "Grok",
    providerMatch: string,
    tokenUsage: SessionTokenUsage | null,
  ): HeaderChip[] => {
    const configured = (accounts?.providerIds ?? []).some((id) =>
      id.toLowerCase().includes(providerMatch),
    );
    if (!configured) return [];
    const own = Object.entries(accounts?.byProfile ?? {}).filter(
      ([, account]) =>
        (account.provider ?? "").toLowerCase().includes(providerMatch) && !isDisableStanding(account.disabled, now),
    );
    const [profileId, account] = own.length === 1 ? own[0] : [undefined, null];
    return [
      {
        key: family,
        family,
        ...(profileId ? { profileId } : {}),
        provider: null,
        percents: [0, 0],
        max: 0,
        tokenUsage,
        account,
        countsTokens: true,
      },
    ];
  };

  // xAI: a sign-in reports its usage (the Grok CLI billing read), so once the
  // runtime has read one successfully, each live sign-in gets its own meter
  // tile, as Claude's accounts do. Until then (the read is undocumented, so a
  // first read that fails must not turn a working account's tile into a
  // fault), and when no sign-in is live (an API key alone), the provider keeps
  // its one token-count tile.
  const grokChips = (): HeaderChip[] => {
    const ids = CHIP_PROVIDER_IDS.Grok ?? [];
    const read = providers.some(
      (provider) => ids.includes(provider.provider.toLowerCase()) && provider.lastSuccessAt !== undefined,
    );
    const meters = read ? familyChips("Grok") : [];
    return meters.length > 0 ? meters : tokenChip("Grok", "xai", grokTokens);
  };

  // Antigravity CLI: one tile per sign-in, which is one per paired computer (agy keeps one Google sign-in there,
  // shared by every Antigravity agent on it), named by the computer. The
  // runtime sends an entry for each, read or not yet, so the entries are the authority; there is no account row.
  const googleChips = (): HeaderChip[] =>
    providers
      .filter((provider) => provider.signIn && (CHIP_PROVIDER_IDS.Google ?? []).includes(provider.provider))
      .map((snap): HeaderChip => {
        const percents = snap.windows.length ? pickHeaderWindows(snap.windows) : [];
        return {
          key: `${snap.provider}:${snap.signIn.nodeId}`,
          family: "Google",
          provider: snap,
          percents,
          max: percents.length > 0 ? Math.max(...percents) : 0,
          tokenUsage: null,
          account: null,
          name: snap.signIn.computerName,
        };
      });

  // Each derived router account (`cliproxy:aN`) gets its own ordinary per-profile header tile, fed from its
  // orchestrated (Claude/Codex) or projected (Antigravity/Grok/Kimi) per-profile snapshot. The unscoped
  // `usageKind: "router-accounts"` snapshot is used solely to surface router-level management-key errors or IP bans.
  const routerChips = (): HeaderChip[] => {
    const unscopedByProvider = new Map<string, ProviderUsageSnapshot>();
    const derivedSnapByProfile = new Map<string, ProviderUsageSnapshot>();
    const perProfileSnapsByProvider = new Map<string, ProviderUsageSnapshot[]>();
    for (const snap of providers) {
      if (snap.usageKind === "router-accounts" && !snap.profileId) {
        const id = snap.provider.toLowerCase();
        if (!unscopedByProvider.has(id)) unscopedByProvider.set(id, snap);
      } else if (snap.profileId) {
        derivedSnapByProfile.set(snap.profileId, snap);
        if (snap.routerAccountStatus !== undefined) {
          const id = snap.provider.toLowerCase();
          const list = perProfileSnapsByProvider.get(id) ?? [];
          list.push(snap);
          perProfileSnapsByProvider.set(id, list);
        }
      }
    }

    const profileMap = accounts?.profiles ?? accounts?.byProfile ?? {};
    const routerProviderIds = new Set<string>(unscopedByProvider.keys());
    for (const [id, meta] of Object.entries(accounts?.usageKinds ?? {})) {
      if (meta.usageKind === "router-accounts") routerProviderIds.add(id.toLowerCase());
    }
    for (const entry of Object.values(profileMap)) {
      if (entry.routerAccount) routerProviderIds.add(entry.provider.toLowerCase());
    }
    if (!accounts) {
      for (const id of perProfileSnapsByProvider.keys()) {
        routerProviderIds.add(id);
      }
    }

    const makeRouterAlertChip = (providerId: string, snap: ProviderUsageSnapshot, routerLabel: string): HeaderChip => ({
      key: `router:${providerId}`,
      family: "Router",
      providerId: snap.provider,
      usageKind: "router-accounts",
      provider: {
        ...snap,
        windows: [],
        routerAccounts: undefined,
      },
      percents: [],
      max: 0,
      tokenUsage: null,
      account: null,
      name: routerLabel,
    });

    const chips: HeaderChip[] = [];

    for (const providerId of routerProviderIds) {
      const own = (provider: string) => provider.toLowerCase() === providerId;
      if (accounts && !accounts.providerIds.some(own)) continue;
      if (providerFamilySwitchedOff(accounts, own)) continue;
      if (allAccountsOperatorDisabled(accounts, own, now)) continue;

      const snap = unscopedByProvider.get(providerId) ?? null;
      const routerLabel =
        snap?.displayName ?? accounts?.usageKinds?.[providerId]?.displayName ?? providerDisplayName(providerId);
      const snapHasFailure = hasRouterSnapshotFailure(snap);

      const derivedEntries = Object.entries(profileMap).filter(
        ([, entry]) => own(entry.provider) && Boolean(entry.routerAccount),
      );
      if (derivedEntries.length > 0) {
        let visibleDerivedCount = 0;
        for (const [profileId, entry] of derivedEntries) {
          const routerAccount = entry.routerAccount!;
          if (isDisableStanding(entry.disabled, now)) continue;
          if (routerAccount.disabledInRouter) continue;
          visibleDerivedCount += 1;

          const ownSnap = derivedSnapByProfile.get(profileId) ?? null;
          const effectiveSnap: ProviderUsageSnapshot | null =
            ownSnap ??
            (snap && snapHasFailure
              ? {
                  provider: snap.provider,
                  displayName: snap.displayName,
                  profileId,
                  windows: [],
                  ...(snap.error ? { error: snap.error } : {}),
                  ...(snap.issue ? { issue: snap.issue } : {}),
                  ...(snap.refreshIssue ? { refreshIssue: snap.refreshIssue } : {}),
                  ...(snap.stale !== undefined ? { stale: snap.stale } : {}),
                  ...(snap.refreshing !== undefined ? { refreshing: snap.refreshing } : {}),
                  ...(snap.observedAt !== undefined ? { observedAt: snap.observedAt } : {}),
                  ...(snap.lastSuccessAt !== undefined ? { lastSuccessAt: snap.lastSuccessAt } : {}),
                  ...(snap.nextRefreshAt !== undefined ? { nextRefreshAt: snap.nextRefreshAt } : {}),
                }
              : null);
          const company = routerAccountLogoId(routerAccount.type);
          const familyLabel = routerAccountFamilyLabel(routerAccount.type) ?? ownSnap?.plan;
          const planName = routerPlanName(routerAccount.type, routerAccount.plan);
          const customName = entry.customName?.trim();
          const operatorLabel = routerAccount.label?.trim();
          const nonOperatorLabel =
            ownSnap?.accountLabel?.trim() ||
            (planName
              ? `${planName} ${routerAccount.prefix}`
              : familyLabel
                ? `${familyLabel} ${routerAccount.prefix}`
                : `${routerLabel} ${routerAccount.prefix}`);
          const name = customName || operatorLabel || nonOperatorLabel;
          const percents = effectiveSnap?.windows.length ? pickHeaderWindows(servingWindows(effectiveSnap.windows)) : [];
          chips.push({
            key: profileId,
            family: "Router",
            providerId: snap?.provider ?? providerId,
            profileId,
            routerAccount: {
              prefix: routerAccount.prefix,
              ...(routerAccount.type ? { type: routerAccount.type } : {}),
              ...(company ? { company } : {}),
              routerLabel,
              ...(familyLabel ? { familyLabel } : {}),
              ...(planName ? { planName } : {}),
              ...(routerAccount.unavailable ? { unavailable: true as const } : {}),
              ...(routerAccount.quotaBlocked ? { quotaBlocked: true as const } : {}),
              ...(routerAccount.retryAt !== undefined ? { retryAt: routerAccount.retryAt } : {}),
            },
            provider: effectiveSnap,
            percents,
            max: percents.length > 0 ? Math.max(...percents) : 0,
            tokenUsage: null,
            account: accounts?.byProfile[profileId] ?? null,
            name,
          });
        }
        // Keep the unscoped router alert visible if every derived account is hidden/disabled while the management key is rejected/banned.
        if (visibleDerivedCount === 0 && snap && snapHasFailure) {
          chips.push(makeRouterAlertChip(providerId, snap, routerLabel));
        }
        continue;
      }

      if (!accounts) {
        const directPerProfile = perProfileSnapsByProvider.get(providerId) ?? [];
        if (directPerProfile.length > 0) {
          for (const ownSnap of directPerProfile) {
            const profileId = ownSnap.profileId!;
            const prefix = profileId.includes(":") ? profileId.slice(profileId.indexOf(":") + 1) : profileId;
            const company = routerAccountLogoId(ownSnap.plan);
            const percents = ownSnap.windows.length ? pickHeaderWindows(servingWindows(ownSnap.windows)) : [];
            chips.push({
              key: profileId,
              family: "Router",
              providerId: ownSnap.provider,
              profileId,
              routerAccount: {
                prefix,
                ...(company ? { company } : {}),
                routerLabel,
                ...(ownSnap.plan ? { familyLabel: ownSnap.plan } : {}),
              },
              provider: ownSnap,
              percents,
              max: percents.length > 0 ? Math.max(...percents) : 0,
              tokenUsage: null,
              account: null,
              name: ownSnap.accountLabel?.trim() || `${ownSnap.plan ?? routerLabel} ${prefix}`,
            });
          }
          continue;
        }
      }

      // Unscoped router snapshot: surfaced solely for router-level management-key errors or IP ban alerts.
      if (snap && snapHasFailure) {
        chips.push(makeRouterAlertChip(providerId, snap, routerLabel));
      }
    }

    return chips;
  };

  return [
    ...cpaKeyBillingChips(),
    ...routerChips(),
    ...familyChips("Claude"),
    ...familyChips("ChatGPT"),
    ...singleCardChip("Kimi Code"),
    ...singleCardChip("Kimi API"),
    ...tokenChip("Ollama", "ollama", ollamaTokens),
    ...grokChips(),
    ...googleChips(),
  ];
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
  const ids = chipProviderIds(chip.family);
  if (ids?.length) return ids[0];
  if (chip.family === "Ollama") return "ollama";
  return undefined;
}

/**
 * Put the header's provider tabs in the operator's own order.
 *
 * The tabs were built in a hardcoded sequence (Claude, ChatGPT, Kimi, Ollama,
 * Grok) while the Accounts page sorts by `providerOrder` from the routing
 * table -- the order the operator set by dragging the cards, and the order the
 * fallback engine actually tries. So the two lists disagreed, and the header
 * gave no clue which provider is first in line.
 *
 * Then by account within a provider, from `accountOrder` -- the per-provider
 * failover order the operator set by dragging account cards, and the order the
 * engine tries them in. Two Claude accounts should read top to bottom here the
 * way they do there.
 *
 * An empty or absent order (older runtime, routing store unavailable) leaves
 * the built-in sequence alone rather than shuffling toward some default.
 */
export function sortHeaderChipsByProviderOrder(
  chips: HeaderChip[],
  providerOrder: readonly string[],
  accountOrder: Record<string, string[]> = {},
): HeaderChip[] {
  const hasAccountOrder = Object.keys(accountOrder).length > 0;
  if (providerOrder.length === 0 && !hasAccountOrder) return chips;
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
      rankOf(a.chip) - rankOf(b.chip)
      || accountRankOf(a.chip) - accountRankOf(b.chip)
      || a.index - b.index)
    .map((entry) => entry.chip);
}

export type HeaderStatusTab = {
  value: string;
  /** What the tile and the detail call the account, by the one rule (`accountDisplayName`): its name, else its
   *  email, else the provider's ("Claude 2" when the family repeats, so several nameless Claude tiles can be told apart). */
  label: string;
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
  for (const chip of chips) totals.set(chip.family, (totals.get(chip.family) ?? 0) + 1);

  const seen = new Map<HeaderChip["family"], number>();
  return chips.map((chip): HeaderStatusTab => {
    const index = (seen.get(chip.family) ?? 0) + 1;
    seen.set(chip.family, index);
    const repeated = (totals.get(chip.family) ?? 0) > 1;
    const customName = chip.account?.customName?.trim();
    // The account's name by the one rule: its name, else its email, else the provider's (told apart by a number
    // when the family repeats). A router-derived account names itself by operator label or plan + prefix.
    const label = chip.routerAccount
      ? customName || chip.name || `${chip.routerAccount.routerLabel} ${chip.routerAccount.prefix}`
      : accountDisplayName({
          accountName: customName || chip.name,
          email: chip.account?.email,
          providerName: repeated ? `${chip.family} ${index}` : chip.family,
        });
    const identity =
      chip.account?.customName ?? chip.account?.email ?? chip.account?.planLabel ?? chip.name;
    return {
      value: `provider:${chip.key}`,
      label,
      title: chip.routerAccount
        ? `${label} (via ${chip.routerAccount.routerLabel})`
        : chip.family === "Router"
          ? (chip.name ?? chip.family)
          : identity
            ? `${chip.family}: ${identity}`
            : chip.family,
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

  // A router-derived account's own non-serving state (`routerAccountStatus`) stays apart from the router's
  // refresh state so a stale router read carrying `refreshIssue` never masks Signed out or Error into Idle.
  const routerAccountStatus = chip.provider?.routerAccountStatus;
  if (routerAccountStatus === "needs-sign-in") {
    return { kind: "error", error: "Signed out" };
  }
  if (routerAccountStatus === "error") {
    return { kind: "error", error: "Account unavailable" };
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

  if (chip.routerAccount?.unavailable || chip.account?.routerAccount?.unavailable) {
    return { kind: "error", error: `Unavailable in ${chip.routerAccount?.routerLabel ?? "CLIProxyAPI"}` };
  }

  if (issue) {
    return { kind: "issue", issue };
  }

  if (chip.max >= 85) {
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
