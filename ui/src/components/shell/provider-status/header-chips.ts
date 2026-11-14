/**
 * Pure helpers behind the provider status panel (private-repo/1p/plans/ui-shell/ B28: moved
 * verbatim out of Layout.tsx). No React here: the per-account chip fan-out,
 * the operator's ordering, the tab list, the compact values, the alert
 * resolution and the footer's freshness line, so each can be unit-tested
 * directly (Layout.headerChips.test.ts). The control that renders them is
 * ./ProviderStatusIndicator.tsx.
 */
import type { ProviderAccount, ProviderAccountsMap, ProviderUsageSnapshot } from "@/gateway/jobsApi";
import {
  formatProviderUsageBalance,
  formatProviderUsageFreshness,
  providerUsageAccountIssue,
  type ProviderAccountCooldown,
  type ProviderAccountIssue,
} from "@/gateway/providerUsage";
import { allAccountsOperatorDisabled, isDisableStanding, providerFamilySwitchedOff } from "@/gateway/providerAccounts";
import { formatDurationSpan } from "@/lib/duration";
import { accountDisplayName } from "@/lib/accountName";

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

type HeaderProviderFamily =
  | "Claude"
  | "ChatGPT"
  | "Kimi Code"
  | "Kimi API"
  | "Ollama"
  | "Grok";

/** Provider ids (runtime provider strings) that back each header meter chip. */
const CHIP_PROVIDER_IDS: Partial<Record<HeaderProviderFamily, string[]>> = {
  Claude: ["anthropic"],
  ChatGPT: ["openai-codex", "openai"],
  "Kimi Code": ["kimi", "kimi-code", "kimi-coding"],
  "Kimi API": ["moonshot"],
};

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
  profileId?: string;
  provider: ProviderUsageSnapshot | null;
  percents: number[];
  max: number;
  tokenUsage: SessionTokenUsage | null;
  account: ProviderAccount | null;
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
 * Ollama / Grok stay a single token-aggregate chip each.
 *
 * Pure (no hooks) so the per-account fan-out can be unit-tested directly.
 */
export function buildHeaderChips(args: {
  providers: ProviderUsageSnapshot[];
  accounts: ProviderAccountsMap | null;
  ollamaTokens: SessionTokenUsage | null;
  grokTokens: SessionTokenUsage | null;
  /** Injectable clock: a timed operator disable expires by derivation, so the
   *  filter below needs a "now" the tests can pin. */
  now?: number;
}): HeaderChip[] {
  const { providers, accounts, ollamaTokens, grokTokens } = args;
  const now = args.now ?? Date.now();

  const familyChips = (family: "Claude" | "ChatGPT"): HeaderChip[] => {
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

  const kimiChip = (family: "Kimi Code" | "Kimi API"): HeaderChip[] => {
    const ids = CHIP_PROVIDER_IDS[family] ?? [];
    const snap = providers.find((provider) => ids.includes(provider.provider.toLowerCase()));
    const configured = (accounts?.providerIds ?? []).some((provider) =>
      ids.includes(provider.toLowerCase()),
    );
    // Once onboard.status is available it is authoritative. Do not keep a
    // removed provider visible from a stale usage snapshot.
    if ((accounts && !configured) || (!accounts && !snap)) {
      return [];
    }
    if (allAccountsOperatorDisabled(accounts, (provider) => ids.includes(provider.toLowerCase()), now)) {
      return [];
    }
    const percents = snap?.windows.length ? pickHeaderWindows(snap.windows) : [];
    return [
      {
        key: family,
        family,
        provider: snap ?? null,
        percents,
        max: percents.length > 0 ? Math.max(...percents) : 0,
        tokenUsage: null,
        account: null,
      },
    ];
  };

  // Ollama / Grok have no rate-limit windows like Claude/ChatGPT. They show as a
  // standing indicator (24h token count, or "·" when idle) -- NOT gated on recent
  // activity -- but ONLY where the provider is actually configured on this
  // instance. "Configured" is matched by the same substring the chip's token
  // aggregate uses (so `cloud-ollama` counts for Ollama, `xai` for Grok), against
  // the configured provider ids from onboard.status. Otherwise the chip would
  // wrongly appear on instances that never set the provider up.
  const tokenChip = (
    family: "Ollama" | "Grok",
    providerMatch: string,
    tokenUsage: SessionTokenUsage | null,
  ): HeaderChip[] => {
    const configured = (accounts?.providerIds ?? []).some((id) =>
      id.toLowerCase().includes(providerMatch),
    );
    return configured
      ? [{ key: family, family, provider: null, percents: [0, 0], max: 0, tokenUsage, account: null }]
      : [];
  };

  return [
    ...familyChips("Claude"),
    ...familyChips("ChatGPT"),
    ...kimiChip("Kimi Code"),
    ...kimiChip("Kimi API"),
    ...tokenChip("Ollama", "ollama", ollamaTokens),
    ...tokenChip("Grok", "xai", grokTokens),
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
  const direct = chip.provider?.provider ?? chip.account?.provider;
  if (direct) return direct.toLowerCase();
  const ids = CHIP_PROVIDER_IDS[chip.family];
  if (ids?.length) return ids[0];
  if (chip.family === "Ollama") return "ollama";
  if (chip.family === "Grok") return "xai";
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
  label: string;
  /** The name the tile shows beside the logo (private-repo/1p/plans/ui-shell/ B61): the
   *  account's own name, or "#N", when its family has more than one account,
   *  so several Claude tiles can be told apart. Null for a family with one
   *  account, whose logo says it all. The full name stays in the title. */
  shortLabel: string | null;
  title: string;
  chip: HeaderChip;
};

/** The background-services tab. Not a provider, so it is not built from a chip
 *  and carries no mute control: there is nothing about it to alert on. */
export const BACKGROUND_STATUS_TAB_VALUE = "background";

/** A tile's floor (B61): wide enough for "13/96/100". Tiles share any spare
 *  width equally and never shrink below this or their own content. */
export const STATUS_TAB_WIDTH_PX = 76;
export const STATUS_TAB_GAP_PX = 2;
/** Enough for the identity block and an alert to share the subscription row
 *  before flex-wrap drops the alert onto its own line. Only a floor: the panel
 *  grows with the tab strip, and is capped at the viewport (minus a gutter) so
 *  a phone gets a panel that fits rather than one that overflows. */
export const STATUS_PANEL_MIN_WIDTH_PX = 380;
/** The strip's 8px side padding plus the track's 3px inset, on both sides. */
export const STATUS_PANEL_HORIZONTAL_CHROME_PX = 22;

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
    // when the family repeats).
    const label = accountDisplayName({
      accountName: customName,
      email: chip.account?.email,
      providerName: repeated ? `${chip.family} ${index}` : chip.family,
    });
    const identity =
      chip.account?.customName ?? chip.account?.email ?? chip.account?.planLabel;
    return {
      value: `provider:${chip.key}`,
      label,
      // "#4", not "4": beside the Claude logo a bare number reads as a model.
      shortLabel: repeated ? customName || `#${index}` : null,
      title: identity ? `${chip.family}: ${identity}` : chip.family,
      chip,
    };
  });
}

/** The tile meter's bars (B61): one per usage window, in the order of the
 *  value's numbers, and only when the tile's value is those numbers. A signed
 *  out account ("–"), a balance and a token count draw no meter. */
export function headerChipMeterPercents(chip: HeaderChip): number[] | null {
  if (chip.percents.length === 0) return null;
  return formatHeaderChipValue(chip) === chip.percents.join("/") ? chip.percents : null;
}

/** The compact value shown beside the original provider glyph in a status tab. */
export function formatHeaderChipValue(chip: HeaderChip): string {
  if (chip.provider?.error?.trim() === "Signed out") return "–";
  if (chip.provider?.balance && chip.percents.length === 0) {
    return formatProviderUsageBalance(chip.provider.balance);
  }
  if (chip.tokenUsage) {
    return chip.tokenUsage.day.totalTokens > 0
      ? formatTokenCount(chip.tokenUsage.day.totalTokens)
      : "·";
  }
  if (chip.provider) return chip.percents.join("/");
  return "·";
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
 * Grok, background services) fall back to when the usage sweep last ran, which
 * is the only reading that exists for them.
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
