import { describe, expect, it } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import type {
  ProviderAccountIssue,
  ProviderAccountsMap,
  ProviderUsageSnapshot,
} from "@/gateway/jobsApi";
import {
  clearAccountCooldown,
  indexAccountCooldowns,
  loadProviderCooldowns,
} from "@/gateway/providerUsage";
import {
  buildHeaderChips,
  buildHeaderStatusTabs,
  chipCooldown,
  cooldownForChip,
  formatRemaining,
  headerChipAlertStateKey,
  headerChipHasAlert,
  headerStatusFreshness,
  resolveHeaderProviderAlert,
  sortHeaderChipsByProviderOrder,
} from "./shell/provider-status/header-chips";
import {
  backIn,
  headerChipTileState,
  tileCaptionText,
  tileStateWords,
  tileValueText,
} from "./shell/provider-status/tile-state";
import {
  firstDegradedProviderTabValue,
  providerStatusTabClassName,
} from "@/lib/provider-status-tabs";
import {
  getProviderAlertMuteMode,
  isProviderAlertMuted,
  reconcileProviderAlertMutes,
  withProviderAlertMute,
  withProviderAlertMuteForever,
  withProviderAlertsSeen,
  withoutProviderAlertMute,
} from "@/lib/provider-alert-mutes";

const z = () => ({ totalTokens: 0, sessionCount: 0 });

const claudeSnap = (over: Partial<ProviderUsageSnapshot>): ProviderUsageSnapshot => ({
  provider: "anthropic",
  displayName: "Claude",
  windows: [{ label: "5h", usedPercent: 42 }],
  ...over,
});

describe("buildHeaderChips (per-account header fan-out)", () => {
  it("renders one Claude chip per account, keyed by profileId (no email labels)", () => {
    const providers = [
      claudeSnap({ profileId: "anthropic:default", windows: [{ label: "5h", usedPercent: 42 }] }),
      claudeSnap({ profileId: "anthropic:work", windows: [{ label: "5h", usedPercent: 7 }] }),
    ];
    const accounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {
        "anthropic:default": { provider: "anthropic", profileSource: "oauth", email: "primary@example.com", fetchedAt: 0 },
        "anthropic:work": { provider: "anthropic", profileSource: "oauth", email: "work@acme.io", fetchedAt: 0 },
      },
      providerIds: ["anthropic"],
    };

    const chips = buildHeaderChips({ providers, accounts, ollamaTokens: null, grokTokens: null });
    const claude = chips.filter((c) => c.family === "Claude");

    // Two chips, one per account, distinguished by profileId (the React key) --
    // the account itself is carried for the dropdown, but no email is shown on
    // the chip.
    expect(claude).toHaveLength(2);
    expect(claude.map((c) => c.key).sort()).toEqual(["anthropic:default", "anthropic:work"]);
    expect(claude.find((c) => c.profileId === "anthropic:work")?.account?.email).toBe("work@acme.io");

    // ChatGPT has no snapshot. Ollama/Grok are not configured here -> no chips.
    expect(chips.filter((c) => c.family === "ChatGPT")).toHaveLength(0);
    expect(chips.filter((c) => c.family === "Ollama")).toHaveLength(0);
    expect(chips.filter((c) => c.family === "Grok")).toHaveLength(0);
  });

  it("no provider data at all -> no chips", () => {
    const chips = buildHeaderChips({ providers: [], accounts: null, ollamaTokens: null, grokTokens: null });
    expect(chips).toHaveLength(0);
  });

  it("shows a connected account immediately while its usage snapshot catches up", () => {
    const accounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {
        "anthropic:default": {
          provider: "anthropic",
          profileSource: "oauth",
          email: "primary@example.com",
          fetchedAt: 0,
        },
      },
      providerIds: ["anthropic"],
    };

    const [chip] = buildHeaderChips({
      providers: [],
      accounts,
      ollamaTokens: null,
      grokTokens: null,
    });

    expect(chip).toMatchObject({
      key: "anthropic:default",
      family: "Claude",
      profileId: "anthropic:default",
      provider: null,
      percents: [],
    });
    // Waiting for its first reading, in words: never a "·" placeholder.
    expect(tileValueText(headerChipTileState(chip, null))).toBe("Not read yet");
  });

  it("does not invent a subscription usage panel for an API-key account", () => {
    const accounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {
        "anthropic:api-key": {
          provider: "anthropic",
          profileSource: "api_key",
          customName: "Direct API",
          fetchedAt: 0,
        },
      },
      providerIds: ["anthropic"],
    };

    const chips = buildHeaderChips({
      providers: [],
      accounts,
      ollamaTokens: null,
      grokTokens: null,
    });

    expect(chips).toHaveLength(0);
  });

  it("drops a removed account without waiting for a new provider usage response", () => {
    const providers = [
      claudeSnap({ profileId: "anthropic:default" }),
      claudeSnap({ profileId: "anthropic:removed" }),
    ];
    const accounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {
        "anthropic:default": {
          provider: "anthropic",
          profileSource: "oauth",
          email: "primary@example.com",
          fetchedAt: 0,
        },
      },
      providerIds: ["anthropic"],
    };

    const chips = buildHeaderChips({
      providers,
      accounts,
      ollamaTokens: null,
      grokTokens: null,
    });

    expect(chips.map((chip) => chip.key)).toEqual(["anthropic:default"]);
  });

  it("Ollama/Grok show ONLY when configured (onboard.status providerIds), idle or not", () => {
    const idle = { hour: z(), day: z(), week: z() };
    const active = { hour: z(), day: { totalTokens: 1234, sessionCount: 2 }, week: z() };
    const base = { byProvider: {}, byProfile: {} };

    // Configured (cloud-ollama matches "ollama"; xai for Grok) -> show even idle.
    const shown = buildHeaderChips({
      providers: [],
      accounts: { ...base, providerIds: ["cloud-ollama", "xai"] },
      ollamaTokens: idle,
      grokTokens: idle,
    });
    expect(shown.filter((c) => c.family === "Ollama")).toHaveLength(1);
    expect(shown.filter((c) => c.family === "Grok")).toHaveLength(1);
    expect(shown.find((c) => c.family === "Ollama")?.tokenUsage).toBe(idle);

    // Not configured -> hidden, even with live usage (the reported bug).
    const hidden = buildHeaderChips({
      providers: [],
      accounts: { ...base, providerIds: [] },
      ollamaTokens: active,
      grokTokens: active,
    });
    expect(hidden.filter((c) => c.family === "Ollama")).toHaveLength(0);
    expect(hidden.filter((c) => c.family === "Grok")).toHaveLength(0);

    // Only Ollama configured -> only Ollama shows.
    const onlyOllama = buildHeaderChips({
      providers: [],
      accounts: { ...base, providerIds: ["ollama"] },
      ollamaTokens: idle,
      grokTokens: idle,
    });
    expect(onlyOllama.filter((c) => c.family === "Ollama")).toHaveLength(1);
    expect(onlyOllama.filter((c) => c.family === "Grok")).toHaveLength(0);
  });

  it("shows Kimi Code quota and Kimi API balance as distinct indicators", () => {
    const providers: ProviderUsageSnapshot[] = [
      {
        provider: "kimi",
        displayName: "Kimi Code",
        windows: [
          { label: "5h", usedPercent: 32 },
          { label: "Week", usedPercent: 61 },
        ],
      },
      {
        provider: "moonshot",
        displayName: "Kimi API",
        windows: [],
        balance: { label: "Available balance", amount: "12.5", currency: "USD" },
      },
    ];
    const accounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {},
      providerIds: ["kimi", "moonshot"],
    };

    const chips = buildHeaderChips({
      providers,
      accounts,
      ollamaTokens: null,
      grokTokens: null,
    });

    expect(chips.map((chip) => chip.family)).toEqual(["Kimi Code", "Kimi API"]);
    expect(chips[0]?.percents).toEqual([32, 61]);
    expect(headerChipTileState(chips[0]!, null)).toEqual({ kind: "meter", percent: 61, label: "Week" });
    expect(chips[1]?.percents).toEqual([]);
    expect(headerChipTileState(chips[1]!, null)).toEqual({ kind: "balance", amount: "$12.50" });
  });

  it("keeps Kimi Code quota primary when extra-usage balance is also available", () => {
    const [chip] = buildHeaderChips({
      providers: [
        {
          provider: "kimi",
          displayName: "Kimi Code",
          windows: [
            { label: "5h", usedPercent: 18 },
            { label: "Week", usedPercent: 44 },
          ],
          balance: { label: "Extra Usage", amount: "8.25", currency: "USD" },
        },
      ],
      accounts: null,
      ollamaTokens: null,
      grokTokens: null,
    });

    expect(headerChipTileState(chip!, null)).toEqual({ kind: "meter", percent: 44, label: "Week" });
  });

  it("drops stale Kimi usage once the provider account list says it was removed", () => {
    const chips = buildHeaderChips({
      providers: [
        {
          provider: "kimi",
          displayName: "Kimi Code",
          windows: [{ label: "5h", usedPercent: 18 }],
        },
      ],
      accounts: { byProvider: {}, byProfile: {}, providerIds: [] },
      ollamaTokens: null,
      grokTokens: null,
    });

    expect(chips.filter((chip) => chip.family === "Kimi Code")).toHaveLength(0);
  });

  it("keeps Kimi Code usage visible for a configured provider alias", () => {
    const chips = buildHeaderChips({
      providers: [
        {
          provider: "kimi",
          displayName: "Kimi Code",
          windows: [{ label: "5h", usedPercent: 18 }],
        },
      ],
      accounts: { byProvider: {}, byProfile: {}, providerIds: ["kimi-coding"] },
      ollamaTokens: null,
      grokTokens: null,
    });

    expect(chips.filter((chip) => chip.family === "Kimi Code")).toHaveLength(1);
  });
});

describe("consolidated header status", () => {
  it("keeps every provider account as its own tab", () => {
    const providers = [
      claudeSnap({ profileId: "anthropic:default" }),
      claudeSnap({ profileId: "anthropic:work" }),
    ];
    const accounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {
        "anthropic:default": { provider: "anthropic", profileSource: "oauth", email: "primary@example.com", fetchedAt: 0 },
        "anthropic:work": {
          provider: "anthropic",
          profileSource: "oauth",
          customName: "D2",
          email: "work@example.com",
          fetchedAt: 0,
        },
      },
      providerIds: ["anthropic", "xai"],
    };

    const chips = buildHeaderChips({ providers, accounts, ollamaTokens: null, grokTokens: null });
    const tabs = buildHeaderStatusTabs(chips);

    expect(tabs.map((tab) => tab.label)).toEqual(["primary@example.com", "D2", "Grok"]);
    expect(tabs.map((tab) => tab.chip.key)).toEqual([
      "anthropic:default",
      "anthropic:work",
      "Grok",
    ]);
  });

  it("selects the first degraded provider in tab order", () => {
    const chips = buildHeaderChips({
      providers: [
        claudeSnap({ profileId: "anthropic:default" }),
        claudeSnap({ profileId: "anthropic:work" }),
      ],
      accounts: null,
      ollamaTokens: null,
      grokTokens: null,
    });
    const tabs = buildHeaderStatusTabs(chips);

    expect(firstDegradedProviderTabValue(tabs, {
      "anthropic:default": null,
      "anthropic:work": "usage:red",
    })).toBe(tabs[1]?.value);
    expect(firstDegradedProviderTabValue(tabs, {
      "anthropic:default": null,
      "anthropic:work": null,
    })).toBeNull();
  });

  it("keeps degraded provider tiles red independently of notification state", () => {
    // red-700, not the lighter --destructive: the dropdown's alert red matches
    // the All-projects pill in the project selector. The red is the text
    // alone (private-repo/1p/plans/ui-shell/ B61): no red border, no ring, no tint.
    // The keyboard's focus ring is the only ring a tile has.
    const unfocused = (classes: string) =>
      classes.split(/\s+/).filter((cls) => !cls.startsWith("focus-visible:")).join(" ");
    for (const selected of [false, true]) {
      const degraded = providerStatusTabClassName({ degraded: true, selected });
      expect(degraded).toContain("text-red-700");
      expect(degraded).toContain("dark:text-red-400");
      expect(unfocused(degraded)).not.toContain("ring-");
      expect(degraded).not.toMatch(/\bborder\b|bg-red-|\/\d{2}\b/);

      const healthy = providerStatusTabClassName({ degraded: false, selected });
      expect(healthy).not.toContain("text-red-700");
      expect(unfocused(healthy)).not.toContain("ring-");
    }
  });

  it("shows the selected tile by elevation, not by a box (B61)", () => {
    // The demo's segmented control: the chosen tile lifts as a surface card on
    // the surface tier, the strip's only shadow; the rest sit flat on the
    // track with a tone-step hover that never looks like the card.
    const selected = providerStatusTabClassName({ degraded: false, selected: true });
    expect(selected).toContain("bg-card");
    expect(selected).toContain("shadow-surface");

    const rest = providerStatusTabClassName({ degraded: false, selected: false });
    expect(rest).toContain("hover:bg-accent");
    expect(rest).toContain("dark:hover:bg-background");
    expect(rest).not.toContain("shadow-surface");
    expect(rest).not.toContain("bg-card");

    for (const classes of [selected, rest]) {
      // No ring-1 box, no translucent fill under the value (ruling 4).
      expect(classes).not.toMatch(/ring-1|ring-inset|bg-muted\/|bg-primary\/|\bborder\b/);
    }
  });

  it("names every tile by the one rule, numbering nameless accounts of a repeated family", () => {
    const providers = [
      claudeSnap({ profileId: "anthropic:default" }),
      claudeSnap({ profileId: "anthropic:work" }),
      claudeSnap({ profileId: "anthropic:other" }),
      claudeSnap({ profileId: "anthropic:fourth" }),
      { ...claudeSnap({ profileId: "openai-codex:default" }), provider: "openai-codex", displayName: "Codex" },
    ];
    const accounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {
        "anthropic:default": { provider: "anthropic", profileSource: "oauth", customName: "D1", fetchedAt: 0 },
        "anthropic:work": { provider: "anthropic", profileSource: "oauth", customName: "  work  ", fetchedAt: 0 },
        "anthropic:other": { provider: "anthropic", profileSource: "oauth", email: "third@example.com", fetchedAt: 0 },
        "anthropic:fourth": { provider: "anthropic", profileSource: "oauth", fetchedAt: 0 },
        "openai-codex:default": { provider: "openai-codex", profileSource: "oauth", customName: "Personal", fetchedAt: 0 },
      },
      providerIds: ["anthropic", "openai-codex"],
    };

    const tabs = buildHeaderStatusTabs(
      buildHeaderChips({ providers, accounts, ollamaTokens: null, grokTokens: null }),
    );
    const byKey = Object.fromEntries(tabs.map((tab) => [tab.chip.key, tab]));

    // The account's name, else its email, else the provider's, numbered where the family repeats.
    expect(byKey["anthropic:default"]?.label).toBe("D1");
    expect(byKey["anthropic:work"]?.label).toBe("work");
    expect(byKey["anthropic:other"]?.label).toBe("third@example.com");
    expect(byKey["anthropic:fourth"]?.label).toBe("Claude 4");
    // A single-account family is named too: its tile no longer leans on the logo alone.
    expect(byKey["openai-codex:default"]?.label).toBe("Personal");
    // The provider, account, and transport stay together in the title the tile carries.
    expect(byKey["anthropic:other"]?.title).toBe("third@example.com · Claude · Direct");
  });

  it("carries the one account of a token-counted provider, so an xAI sign-in names its tile", () => {
    const [grok] = buildHeaderChips({
      providers: [],
      accounts: {
        byProvider: {},
        byProfile: { "xai:supergrok": { provider: "xai", profileSource: "oauth", email: "ada@example.com", fetchedAt: 0 } },
        providerIds: ["xai"],
      },
      ollamaTokens: null,
      grokTokens: null,
    });
    expect(grok?.family).toBe("Grok");
    expect(grok?.profileId).toBe("xai:supergrok");
    expect(buildHeaderStatusTabs([grok!])[0]?.label).toBe("ada@example.com");
  });

  it("turns the Grok tile into each xAI sign-in's meter once it has a usage reading, leaving the API key no tile", () => {
    const accounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {
        "xai:default": { provider: "xai", profileSource: "oauth", email: "ada@example.com", fetchedAt: 0 },
        "xai:api-key": { provider: "xai", profileSource: "api_key", fetchedAt: 0 },
      },
      providerIds: ["xai"],
    };
    const busy = { hour: z(), day: { totalTokens: 31_000, sessionCount: 2 }, week: z() };

    // Before the first reading: the one token-count tile, as before.
    const [counted] = buildHeaderChips({ providers: [], accounts, ollamaTokens: null, grokTokens: busy });
    expect(counted).toMatchObject({ family: "Grok", countsTokens: true });
    expect(tileValueText(headerChipTileState(counted!, null))).toBe("31k tokens");

    // A first read that failed is no reading: the working account keeps its token tile.
    const failed: ProviderUsageSnapshot = {
      provider: "xai",
      displayName: "xAI",
      profileId: "xai:default",
      windows: [],
      error: "HTTP 403",
      observedAt: Date.now(),
    };
    const [stillCounted] = buildHeaderChips({ providers: [failed], accounts, ollamaTokens: null, grokTokens: busy });
    expect(stillCounted).toMatchObject({ family: "Grok", countsTokens: true, provider: null });

    const snapshot: ProviderUsageSnapshot = {
      provider: "xai",
      displayName: "xAI",
      profileId: "xai:default",
      windows: [{ label: "Week", usedPercent: 64, resetAt: Date.now() + 86_400_000 }],
      lastSuccessAt: Date.now(),
    };
    const chips = buildHeaderChips({ providers: [snapshot], accounts, ollamaTokens: null, grokTokens: busy });
    expect(chips).toHaveLength(1);
    const [meter] = chips;
    expect(meter).toMatchObject({ family: "Grok", profileId: "xai:default", provider: snapshot, max: 64 });
    expect(meter?.countsTokens).toBeUndefined();
    expect(headerChipTileState(meter!, null)).toEqual({ kind: "meter", percent: 64, label: "Week" });
    expect(buildHeaderStatusTabs([meter!])[0]?.label).toBe("ada@example.com");

    // The sign-in switched off while the key serves: the provider's token tile comes back.
    const signInOff: ProviderAccountsMap = {
      ...accounts,
      byProfile: {
        ...accounts.byProfile,
        "xai:default": { ...accounts.byProfile["xai:default"]!, disabled: { until: null, setAt: 0 } },
      },
    };
    const [keyOnly] = buildHeaderChips({ providers: [snapshot], accounts: signInOff, ollamaTokens: null, grokTokens: busy });
    expect(keyOnly).toMatchObject({ family: "Grok", countsTokens: true, profileId: "xai:api-key" });
  });

  // What a tile says (2026-11-14, Frank: "a proper redesign of this"): one state in words per account, never the
  // slash-joined figures ("4/56/22") or the "·" the tiles used to carry.
  const cooldown = (until: number) => ({ profileId: "anthropic:default", provider: "anthropic", label: "default", until, reason: "rate-limit" });

  it("gives a tile the most-used limit as one percentage and one meter, not the figures of every window", () => {
    const [chip] = buildHeaderChips({
      providers: [
        claudeSnap({
          windows: [
            { label: "5h", usedPercent: 4 },
            { label: "Week", usedPercent: 56 },
            { label: "Fable 5", usedPercent: 22 },
            { label: "Opus week", usedPercent: 71.6 },
          ],
        }),
      ],
      accounts: null,
      ollamaTokens: null,
      grokTokens: null,
    });
    const state = headerChipTileState(chip!, null);
    // All four windows count, not only the three the alert reads.
    expect(state).toEqual({ kind: "meter", percent: 72, label: "Opus week" });
    expect(tileValueText(state)).toBe("72%");
    expect(tileStateWords(state, 0)).toBe("72% of Opus week used");
    expect(tileValueText(state)).not.toContain("/");
  });

  it("says Paused with when it is back, the time counting down from the cooldown", () => {
    const [chip] = buildHeaderChips({
      providers: [claudeSnap({ profileId: "anthropic:default", windows: [{ label: "Week", usedPercent: 100 }] })],
      accounts: null,
      ollamaTokens: null,
      grokTokens: null,
    });
    const now = 1_000_000;
    const until = now + (42 * 3600 + 5 * 60) * 1000;
    const state = headerChipTileState(chip!, cooldown(until));
    expect(state).toEqual({ kind: "paused", until });
    expect(tileValueText(state)).toBe("Paused");
    expect(tileCaptionText(state, now)).toBe("back in 1d 18h");
    expect(tileStateWords(state, now)).toBe("paused, back in 1d 18h");
    // Run out between reads: never "back in any moment".
    expect(backIn(0)).toBe("back any moment");
  });

  it("says Idle for an account that has used nothing and a token count with nothing in the last day", () => {
    const [unused] = buildHeaderChips({
      providers: [claudeSnap({ windows: [{ label: "5h", usedPercent: 0 }, { label: "Week", usedPercent: 0 }] })],
      accounts: null,
      ollamaTokens: null,
      grokTokens: null,
    });
    expect(tileValueText(headerChipTileState(unused!, null))).toBe("Idle");

    const idle = { hour: z(), day: z(), week: z() };
    const busy = { hour: z(), day: { totalTokens: 31_000, sessionCount: 2 }, week: z() };
    const base = { byProvider: {}, byProfile: {}, providerIds: ["xai"] };
    const [quiet] = buildHeaderChips({ providers: [], accounts: base, ollamaTokens: null, grokTokens: idle });
    expect(headerChipTileState(quiet!, null)).toEqual({ kind: "idle" });
    const [counted] = buildHeaderChips({ providers: [], accounts: base, ollamaTokens: null, grokTokens: busy });
    const state = headerChipTileState(counted!, null);
    expect(tileValueText(state)).toBe("31k tokens");
    expect(tileCaptionText(state, 0)).toBe("last 24 hours");
  });

  it("says Signed out, and a problem by the account's own title, ahead of any usage", () => {
    const [signedOut] = buildHeaderChips({
      providers: [claudeSnap({ error: "Signed out", windows: [{ label: "5h", usedPercent: 40 }] })],
      accounts: null,
      ollamaTokens: null,
      grokTokens: null,
    });
    expect(tileValueText(headerChipTileState(signedOut!, null))).toBe("Signed out");

    const [chip] = buildHeaderChips({
      providers: [claudeSnap({ profileId: "anthropic:default" })],
      accounts: null,
      ollamaTokens: null,
      grokTokens: null,
    });
    const issue: ProviderAccountIssue = {
      profileId: "anthropic:default",
      provider: "anthropic",
      label: "default",
      reason: "billing",
      severity: "error",
      title: "API key rejected",
      message: "The provider refused the key.",
      action: "reconnect",
      actionLabel: "Reconnect",
      attention: true,
      credentialType: "oauth",
      source: "oauth_refresh",
    };
    const state = headerChipTileState(chip!, null, issue);
    expect(tileValueText(state)).toBe("API key rejected");
    expect(tileStateWords(state, 0)).toBe("API key rejected");
  });

  it("aggregates provider errors, cooldowns, and red-level usage as alerts", () => {
    const healthy = buildHeaderChips({
      providers: [claudeSnap({ profileId: "anthropic:default" })],
      accounts: null,
      ollamaTokens: null,
      grokTokens: null,
    })[0];

    expect(headerChipHasAlert(healthy, null)).toBe(false);
    expect(headerChipHasAlert({ ...healthy, max: 85 }, null)).toBe(true);
    expect(
      headerChipHasAlert(
        { ...healthy, provider: claudeSnap({ error: "Signed out", windows: [] }) },
        null,
      ),
    ).toBe(true);
    expect(
      headerChipHasAlert(healthy, {
        profileId: "anthropic:default",
        provider: "anthropic",
        label: "default",
        until: Date.now() + 60_000,
        reason: "rate-limit",
      }),
    ).toBe(true);
  });

  it("keeps an alert-state key stable across usage ticks and changes it for a new state", () => {
    const healthy = buildHeaderChips({
      providers: [claudeSnap({ profileId: "anthropic:default" })],
      accounts: null,
      ollamaTokens: null,
      grokTokens: null,
    })[0];
    const cooldown = {
      profileId: "anthropic:default",
      provider: "anthropic",
      label: "default",
      until: 10_000,
      reason: "rate-limit",
    };

    expect(headerChipAlertStateKey(healthy, null)).toBeNull();
    expect(headerChipAlertStateKey({ ...healthy, max: 85 }, null)).toBe("usage:red");
    expect(headerChipAlertStateKey({ ...healthy, max: 99 }, null)).toBe("usage:red");
    expect(headerChipAlertStateKey(healthy, cooldown)).toBe("cooldown:rate-limit:10000");
    expect(headerChipAlertStateKey(healthy, { ...cooldown, until: 20_000 })).not.toBe(
      headerChipAlertStateKey(healthy, cooldown),
    );
    expect(
      headerChipAlertStateKey(
        { ...healthy, provider: claudeSnap({ error: "Signed out", windows: [] }) },
        null,
      ),
    ).toBe("error:Signed out");
    expect(
      headerChipAlertStateKey(
        {
          ...healthy,
          provider: claudeSnap({
            error: "Signed out",
            windows: [],
            issue: {
              reason: "auth",
              severity: "error",
              title: "Claude credentials rejected",
              message: "Reconnect this Claude account.",
              action: "reconnect",
              actionLabel: "Reconnect Claude",
              attention: true,
            },
          }),
        },
        null,
      ),
    ).toBe("issue:auth:Claude credentials rejected");
  });

  it("treats a rate-limit issue and cooldown as one cooldown action", () => {
    const chip = buildHeaderChips({
      providers: [
        claudeSnap({
          profileId: "anthropic:default",
          error: "HTTP 429",
          issue: {
            reason: "rate_limit",
            severity: "warning",
            title: "Claude usage limit reached",
            message: "This account is paused while its provider limit recovers.",
            action: "wait",
            actionLabel: "Wait for reset",
            attention: true,
          },
        }),
      ],
      accounts: null,
      ollamaTokens: null,
      grokTokens: null,
    })[0];
    const cooldown = {
      profileId: "anthropic:default",
      provider: "anthropic",
      label: "default",
      until: 10_000,
      reason: "rate-limit",
    };

    expect(resolveHeaderProviderAlert(chip, cooldown)).toEqual({
      kind: "cooldown",
      cooldown,
    });
    expect(headerChipAlertStateKey(chip, cooldown)).toBe("cooldown:rate-limit:10000");
  });

  it("uses current router health instead of a stale usage authentication error", () => {
    const chip = buildHeaderChips({
      providers: [
        claudeSnap({
          profileId: "anthropic:default",
          error: "Signed out",
          issue: {
            reason: "auth",
            severity: "error",
            title: "Claude credentials rejected",
            message: "Reconnect this Claude account.",
            action: "reconnect",
            actionLabel: "Reconnect Claude",
            attention: true,
          },
        }),
      ],
      accounts: null,
      ollamaTokens: null,
      grokTokens: null,
    })[0];
    const cooldown = {
      profileId: "anthropic:default",
      provider: "anthropic",
      label: "default",
      until: 20_000,
      reason: "weekly-limit",
    };
    const healthIssue: ProviderAccountIssue = {
      reason: "rate_limit",
      severity: "warning",
      title: "Claude usage limit reached",
      message: "This account is paused while its provider limit recovers.",
      action: "wait",
      actionLabel: "Wait for reset",
      attention: true,
      profileId: "anthropic:default",
      provider: "anthropic",
      label: "default",
      credentialType: "oauth",
      source: "usage_cooldown",
      until: 20_000,
    };

    expect(resolveHeaderProviderAlert(chip, cooldown, healthIssue)).toEqual({
      kind: "cooldown",
      cooldown,
    });
    expect(headerChipAlertStateKey(chip, cooldown, healthIssue)).toBe(
      "cooldown:weekly-limit:20000",
    );
  });

  it("keeps an active authentication failure distinct from a cooldown", () => {
    const chip = buildHeaderChips({
      providers: [claudeSnap({ profileId: "anthropic:default" })],
      accounts: null,
      ollamaTokens: null,
      grokTokens: null,
    })[0];
    const cooldown = {
      profileId: "anthropic:default",
      provider: "anthropic",
      label: "default",
      until: 20_000,
      reason: "weekly-limit",
    };
    const authIssue: ProviderAccountIssue = {
      reason: "auth",
      severity: "error",
      title: "Claude credentials rejected",
      message: "Reconnect this Claude account.",
      action: "reconnect",
      actionLabel: "Reconnect Claude",
      attention: true,
      profileId: "anthropic:default",
      provider: "anthropic",
      label: "default",
      credentialType: "oauth",
      source: "disabled",
      until: 20_000,
    };

    expect(resolveHeaderProviderAlert(chip, cooldown, authIssue)).toEqual({
      kind: "issue",
      issue: authIssue,
    });
  });

  it("mutes only the matching provider state and clears the mute when that state changes", () => {
    const mutes = withProviderAlertMute({}, "anthropic:default", "usage:red");

    expect(isProviderAlertMuted(mutes, "anthropic:default", "usage:red")).toBe(true);
    expect(isProviderAlertMuted(mutes, "anthropic:work", "usage:red")).toBe(false);
    expect(
      reconcileProviderAlertMutes(mutes, {
        "anthropic:default": "usage:red",
      }),
    ).toBe(mutes);
    expect(
      reconcileProviderAlertMutes(mutes, {
        "anthropic:default": null,
      }),
    ).toEqual({});
    expect(
      reconcileProviderAlertMutes(mutes, {
        "anthropic:default": "error:Signed out",
      }),
    ).toEqual({});
    expect(reconcileProviderAlertMutes(mutes, {})).toBe(mutes);
    expect(reconcileProviderAlertMutes(mutes, {}, true)).toEqual({});
  });

  it("marks every current warning as seen without replacing permanent mutes", () => {
    const permanent = withProviderAlertMuteForever({}, "openai-codex:work");
    const seen = withProviderAlertsSeen(permanent, {
      "anthropic:default": "usage:red",
      "openai-codex:work": "error:Signed out",
      Ollama: null,
    });

    expect(seen).toEqual({
      "anthropic:default": "usage:red",
      "openai-codex:work": "forever",
    });
    expect(withProviderAlertsSeen(seen, {
      "anthropic:default": "usage:red",
      "openai-codex:work": "error:Signed out",
    })).toBe(seen);
  });

  it("keeps a permanent mute through state changes until it is manually removed", () => {
    const mutes = withProviderAlertMuteForever({}, "anthropic:default");

    expect(getProviderAlertMuteMode(mutes, "anthropic:default", null)).toBe("forever");
    expect(isProviderAlertMuted(mutes, "anthropic:default", "usage:red")).toBe(true);
    expect(
      reconcileProviderAlertMutes(
        mutes,
        { "anthropic:default": "error:Signed out" },
        true,
      ),
    ).toBe(mutes);
    expect(reconcileProviderAlertMutes(mutes, {}, true)).toBe(mutes);
    expect(withoutProviderAlertMute(mutes, "anthropic:default")).toEqual({});
  });
});

function fakeGw(request: GatewayClient["request"]): GatewayClient {
  return { status: "connected", request } as unknown as GatewayClient;
}

describe("per-account cooldown (driven through the cooldowns.list RPC)", () => {
  it("greys ONLY the cooled account's chip, not its sibling", async () => {
    const until = Date.now() + 3_600_000;
    const gw = fakeGw((async (method: string) =>
      method === "cooldowns.list"
        ? {
            ok: true,
            payload: {
              cooldowns: [
                { profileId: "anthropic:work", provider: "anthropic", label: "work", until, reason: "weekly-limit" },
              ],
            },
          }
        : { ok: false }) as GatewayClient["request"]);

    // Drive the keyed map from the real RPC parse (not hand-built data), so a
    // dead RPC contract would fail this test.
    const map = indexAccountCooldowns(await loadProviderCooldowns(gw));

    expect(cooldownForChip(map, "anthropic:work")?.profileId).toBe("anthropic:work");
    expect(cooldownForChip(map, "anthropic:default")).toBeNull();
    expect(cooldownForChip(map, undefined)).toBeNull();
  });

  it("drops already-expired cooldowns", () => {
    const map = indexAccountCooldowns([
      { profileId: "anthropic:work", provider: "anthropic", label: "work", until: Date.now() - 1_000, reason: "rate-limit" },
    ]);
    expect(cooldownForChip(map, "anthropic:work")).toBeNull();
  });

  it("clear button lifts ONE account by profileId (never the whole provider)", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const gw = fakeGw((async (method: string, params: unknown) => {
      calls.push({ method, params });
      return { ok: true, payload: { ok: true } };
    }) as GatewayClient["request"]);

    await clearAccountCooldown(gw, "anthropic:work");

    expect(calls).toEqual([{ method: "cooldowns.clear", params: { profileId: "anthropic:work" } }]);
  });
});

describe("formatRemaining (live cooldown countdown)", () => {
  it("counts down with seconds under an hour, coarser above", () => {
    expect(formatRemaining(0)).toBe("any moment");
    expect(formatRemaining(-5_000)).toBe("any moment");
    expect(formatRemaining(45_000)).toBe("45s");
    expect(formatRemaining(125_000)).toBe("2m 05s"); // seconds tick (zero-padded)
    expect(formatRemaining(3_725_000)).toBe("1h 2m");
    expect(formatRemaining(90_000_000)).toBe("1d 1h");
  });
});

describe("header chips: the operator's own offs are decluttered", () => {
  const NOW = 1_800_000_000_000;

  const accountsWith = (
    entries: Array<[string, { provider: string; disabled?: { until: number | null; setAt: number } }]>,
  ): ProviderAccountsMap => ({
    byProfile: Object.fromEntries(
      entries.map(([profileId, a]) => [
        profileId,
        { provider: a.provider, profileSource: "oauth" as const, fetchedAt: 1, disabled: a.disabled },
      ]),
    ),
    byProvider: {},
    providerIds: [...new Set(entries.map(([, a]) => a.provider))],
  });

  const chipsFor = (accounts: ProviderAccountsMap, providers: ProviderUsageSnapshot[] = []) =>
    buildHeaderChips({ providers, accounts, ollamaTokens: null, grokTokens: null, now: NOW });

  it("hides a provider whose every account the operator turned off", () => {
    const chips = chipsFor(
      accountsWith([
        ["anthropic:default", { provider: "anthropic", disabled: { until: null, setAt: 1 } }],
        ["anthropic:work", { provider: "anthropic", disabled: { until: NOW + 60_000, setAt: 1 } }],
      ]),
    );
    expect(chips.filter((c) => c.family === "Claude")).toHaveLength(0);
  });

  // The case that must NOT hide: the provider can still serve on its other
  // account, so removing it from the header would hide a working provider.
  it("keeps a provider that still has one account switched on, minus the off one", () => {
    const chips = chipsFor(
      accountsWith([
        ["anthropic:default", { provider: "anthropic", disabled: { until: null, setAt: 1 } }],
        ["anthropic:work", { provider: "anthropic" }],
      ]),
    );
    // The provider stays -- it can still serve -- but only through the account
    // that is on. A chip is per account, so the one switched off leaves with
    // it; keeping it offered a route the operator had deliberately closed.
    const claude = chips.filter((c) => c.family === "Claude");
    expect(claude).toHaveLength(1);
    expect(claude[0]?.profileId).toBe("anthropic:work");
  });

  // Expiry is derivation and nothing sweeps the store, so a lapsed disable
  // keeps arriving on the wire. Trusting the field's presence would hide a
  // provider that came back hours ago.
  it("ignores a disable whose time has passed", () => {
    const chips = chipsFor(
      accountsWith([
        ["anthropic:default", { provider: "anthropic", disabled: { until: NOW - 1, setAt: 1 } }],
      ]),
    );
    expect(chips.filter((c) => c.family === "Claude")).toHaveLength(1);
  });

  it("leaves a provider with no operator disables alone", () => {
    const chips = chipsFor(accountsWith([["anthropic:default", { provider: "anthropic" }]]));
    expect(chips.filter((c) => c.family === "Claude")).toHaveLength(1);
  });
});

/**
 * The header's tabs were built in a fixed sequence while the Accounts page
 * sorts by the operator's saved `providerOrder`, so the two lists disagreed
 * about which provider comes first -- including which one the fallback engine
 * actually tries first.
 */
describe("header chips follow the operator's provider order", () => {
  const chip = (family: string, provider?: string, profileId?: string) => ({
    key: profileId ?? family,
    family,
    profileId,
    provider: provider ? ({ provider, displayName: family, windows: [] }) : null,
    percents: [],
    max: 0,
    tokenUsage: null,
    account: null,
  }) as unknown as Parameters<typeof sortHeaderChipsByProviderOrder>[0][number];

  it("reorders to match, and sorts the unranked last", () => {
    const chips = [
      chip("Claude", "anthropic"),
      chip("ChatGPT", "openai-codex"),
      chip("Kimi API", "moonshot"),
    ];

    const sorted = sortHeaderChipsByProviderOrder(chips, ["moonshot", "openai-codex"]);

    // moonshot and openai-codex are ranked; anthropic is not, so it follows
    // them -- the same rule the Accounts page applies to the same list.
    expect(sorted.map((c) => c.family)).toEqual(["Kimi API", "ChatGPT", "Claude"]);
  });

  it("keeps several accounts of one provider in the order they were built", () => {
    const chips = [
      chip("ChatGPT", "openai-codex"),
      chip("Claude", "anthropic", "anthropic:default"),
      chip("Claude", "anthropic", "anthropic:work"),
    ];

    const sorted = sortHeaderChipsByProviderOrder(chips, ["anthropic", "openai-codex"]);

    expect(sorted.map((c) => c.profileId ?? c.family)).toEqual([
      "anthropic:default",
      "anthropic:work",
      "ChatGPT",
    ]);
  });

  it("leaves the built-in sequence alone when no order is configured", () => {
    const chips = [chip("Claude", "anthropic"), chip("ChatGPT", "openai-codex")];

    // An older runtime, or a routing store that did not answer. Shuffling
    // toward some default would be worse than doing nothing.
    expect(sortHeaderChipsByProviderOrder(chips, [])).toBe(chips);
  });

  it("ranks the keyless indicators by their real provider ids", () => {
    const chips = [chip("Claude", "anthropic"), chip("Ollama"), chip("Grok")];

    const sorted = sortHeaderChipsByProviderOrder(chips, ["xai", "ollama", "anthropic"]);

    expect(sorted.map((c) => c.family)).toEqual(["Grok", "Ollama", "Claude"]);
  });

  it("orders the accounts inside a provider by the operator's failover order", () => {
    const chips = [
      chip("Claude", "anthropic", "anthropic:work"),
      chip("Claude", "anthropic", "anthropic:default"),
      chip("ChatGPT", "openai-codex"),
    ];

    // The operator dragged `default` above `work` on the Accounts page, which
    // is also the order the fallback engine tries them. Providers were already
    // right; the accounts under one provider kept their build order and so
    // disagreed with the page directly below.
    const sorted = sortHeaderChipsByProviderOrder(chips, ["anthropic", "openai-codex"], {
      anthropic: ["anthropic:default", "anthropic:work"],
    });

    expect(sorted.map((c) => c.profileId ?? c.family)).toEqual([
      "anthropic:default",
      "anthropic:work",
      "ChatGPT",
    ]);
  });

  it("sorts an account missing from the order last, without disturbing the ranked ones", () => {
    const chips = [
      chip("Claude", "anthropic", "anthropic:fresh"),
      chip("Claude", "anthropic", "anthropic:work"),
      chip("Claude", "anthropic", "anthropic:default"),
    ];

    // An account connected since the order was last saved has no rank yet. It
    // trails the ranked pair rather than displacing them.
    const sorted = sortHeaderChipsByProviderOrder(chips, ["anthropic"], {
      anthropic: ["anthropic:default", "anthropic:work"],
    });

    expect(sorted.map((c) => c.profileId)).toEqual([
      "anthropic:default",
      "anthropic:work",
      "anthropic:fresh",
    ]);
  });

  it("applies the account order even when no provider order came back", () => {
    const chips = [
      chip("Claude", "anthropic", "anthropic:work"),
      chip("Claude", "anthropic", "anthropic:default"),
    ];

    // The routing store answers with providerOrder; onboard.status carries
    // accountOrder. Either can arrive alone, and the half we have is still
    // worth honouring.
    const sorted = sortHeaderChipsByProviderOrder(chips, [], {
      anthropic: ["anthropic:default", "anthropic:work"],
    });

    expect(sorted.map((c) => c.profileId)).toEqual(["anthropic:default", "anthropic:work"]);
  });

  it("never reorders across providers to satisfy an account order", () => {
    const chips = [
      chip("ChatGPT", "openai-codex", "openai-codex:default"),
      chip("Claude", "anthropic", "anthropic:work"),
      chip("Claude", "anthropic", "anthropic:default"),
    ];

    // Provider rank is the first key: openai-codex leads whatever the account
    // ranks say, and Claude's accounts sort only among themselves.
    const sorted = sortHeaderChipsByProviderOrder(chips, ["openai-codex", "anthropic"], {
      anthropic: ["anthropic:default", "anthropic:work"],
      "openai-codex": ["openai-codex:default"],
    });

    expect(sorted.map((c) => c.profileId)).toEqual([
      "openai-codex:default",
      "anthropic:default",
      "anthropic:work",
    ]);
  });

  it("orders Default Pool accounts first in exact flat priority order even when legacy providerOrder puts google-antigravity last", () => {
    const chips = [
      chip("Claude", "anthropic", "anthropic:d2-direct"),
      chip("ChatGPT", "openai-codex", "openai-codex:default"),
      chip("Antigravity", "google-antigravity", "google-antigravity:via:cliproxy:a8"),
      chip("Antigravity", "google-antigravity", "google-antigravity:via:cliproxy:a9"),
      chip("Ollama"),
    ];

    const sorted = sortHeaderChipsByProviderOrder(
      chips,
      ["anthropic", "openai-codex", "ollama", "google-antigravity"],
      {
        anthropic: ["anthropic:d2-direct"],
        "openai-codex": ["openai-codex:default"],
        "google-antigravity": ["google-antigravity:via:cliproxy:a9", "google-antigravity:via:cliproxy:a8"],
      },
      [
        "google-antigravity:via:cliproxy:a8",
        "anthropic:d2-direct",
        "google-antigravity:via:cliproxy:a9",
      ],
    );

    expect(sorted.map((c) => c.profileId ?? c.family)).toEqual([
      "google-antigravity:via:cliproxy:a8",
      "anthropic:d2-direct",
      "google-antigravity:via:cliproxy:a9",
      "openai-codex:default",
      "Ollama",
    ]);
  });

  it("distinguishes duplicate-named Direct and via CLIProxyAPI accounts in tab titles while keeping tile labels crisp", () => {
    const via = {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a8",
      ref: "a8",
      label: "CLIProxyAPI",
    };
    const accounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {
        "anthropic:d2-direct": { provider: "anthropic", profileSource: "oauth", customName: "D2", fetchedAt: 0 },
        "anthropic:via:cliproxy:a1": {
          provider: "anthropic",
          profileSource: "oauth",
          customName: "D2",
          via: { ...via, prefix: "a1", ref: "a1" },
          fetchedAt: 0,
        },
        "google-antigravity:via:cliproxy:a8": {
          provider: "google-antigravity",
          profileSource: "oauth",
          customName: "D2",
          via,
          fetchedAt: 0,
        },
      },
      providerIds: ["anthropic", "google-antigravity"],
    };
    const providers = [
      claudeSnap({ profileId: "anthropic:d2-direct" }),
      { ...claudeSnap({ profileId: "anthropic:via:cliproxy:a1" }), viaLabel: "CLIProxyAPI" },
      {
        provider: "google-antigravity",
        displayName: "Google Antigravity",
        profileId: "google-antigravity:via:cliproxy:a8",
        viaLabel: "CLIProxyAPI",
        windows: [{ label: "Week", usedPercent: 38 }],
      },
    ];

    const chips = sortHeaderChipsByProviderOrder(
      buildHeaderChips({ providers, accounts, ollamaTokens: null, grokTokens: null }),
      ["anthropic", "google-antigravity"],
      {},
      ["google-antigravity:via:cliproxy:a8", "anthropic:via:cliproxy:a1", "anthropic:d2-direct"],
    );
    const tabs = buildHeaderStatusTabs(chips);

    expect(tabs.map((tab) => tab.label)).toEqual(["D2", "D2", "D2"]);
    expect(tabs.map((tab) => tab.title)).toEqual([
      "D2 · Antigravity · via CLIProxyAPI",
      "D2 · Claude · via CLIProxyAPI",
      "D2 · Claude · Direct",
    ]);
  });
});

/**
 * The freshness line used to sit under each tab's meters, above a footer whose
 * whole width was a "Manage providers" link. It now reads once in that footer,
 * next to a refresh control, so the panel says when it last heard from the
 * provider and offers to ask again in the same place.
 */
describe("status panel freshness line", () => {
  const now = 1_700_000_000_000;
  const chipWith = (over: Record<string, unknown>) =>
    ({
      key: "anthropic:default",
      family: "Claude",
      profileId: "anthropic:default",
      provider: null,
      percents: [],
      max: 0,
      tokenUsage: null,
      account: null,
      ...over,
    }) as unknown as NonNullable<Parameters<typeof headerStatusFreshness>[0]>;

  it("prefers the active provider's own reading", () => {
    const chip = chipWith({
      provider: {
        provider: "anthropic",
        displayName: "Claude",
        windows: [],
        lastSuccessAt: now - 5 * 60_000,
      },
    });

    expect(headerStatusFreshness(chip, now - 60_000, now)).toBe("Updated 5m ago");
  });

  it("keeps the retry schedule, which is the part worth reading on a stale meter", () => {
    const chip = chipWith({
      provider: {
        provider: "anthropic",
        displayName: "Claude",
        windows: [],
        lastSuccessAt: now - 5 * 60_000,
        stale: true,
        nextRefreshAt: now + 2 * 60_000,
      },
    });

    expect(headerStatusFreshness(chip, undefined, now)).toBe("Updated 5m ago · retrying in 2m");
  });

  it("falls back to the sweep time for an indicator with no snapshot of its own", () => {
    // Ollama and Grok are counted from session tokens, not a usage reading, so
    // when the sweep ran is the only freshness they have.
    const chip = chipWith({ key: "Ollama", family: "Ollama", profileId: undefined });

    expect(headerStatusFreshness(chip, now - 3 * 60_000, now)).toBe("Updated 3m ago");
  });

  it("holds still while a refresh is in flight, rather than blinking", () => {
    // Pressing refresh used to swap this to "... · refreshing" and back within a
    // few hundred ms. The string changes width, so the row twitched. The
    // spinning icon says a request is out without moving anything.
    const settled = {
      provider: "anthropic",
      displayName: "Claude",
      windows: [],
      lastSuccessAt: now - 5 * 60_000,
    };
    const chip = chipWith({ provider: settled });
    const refreshingChip = chipWith({ provider: { ...settled, refreshing: true } });

    expect(headerStatusFreshness(refreshingChip, undefined, now)).toBe(
      headerStatusFreshness(chip, undefined, now),
    );
    expect(headerStatusFreshness(refreshingChip, undefined, now)).toBe("Updated 5m ago");
  });

  it("stays silent rather than inventing a time before the first reading", () => {
    // The background services tab has no chip at all, and a panel opened before
    // the first sweep has no time to show. Neither should read as an age.
    expect(headerStatusFreshness(null, undefined, now)).toBeNull();
    expect(headerStatusFreshness(chipWith({}), undefined, now)).toBeNull();
  });
});

/**
 * A provider the operator switched off in Settings can serve nothing, so the
 * header must not keep offering it. Distinct from a cooldown or a failure,
 * which keep their chips: the operator did not choose those and needs to see
 * them.
 */
describe("a provider switched off by the operator leaves the header", () => {
  const accountsWithSwitchedOff = (): ProviderAccountsMap => ({
    byProvider: {},
    byProfile: {
      "anthropic:default": {
        provider: "anthropic",
        profileSource: "oauth",
        email: "primary@example.com",
        fetchedAt: 0,
      },
    },
    // The provider is gone from providerIds AND named in switchedOffProviders:
    // the header's families read one or the other, so both carry the fact.
    providerIds: [],
    switchedOffProviders: ["anthropic"],
  });

  it("drops a family built from its account rows", () => {
    const chips = buildHeaderChips({
      providers: [claudeSnap({ profileId: "anthropic:default" })],
      accounts: accountsWithSwitchedOff(),
      ollamaTokens: null,
      grokTokens: null,
    });

    // Claude chips come from byProfile, not providerIds, so the account row
    // alone would otherwise still paint one.
    expect(chips.filter((chip) => chip.family === "Claude")).toHaveLength(0);
  });

  it("drops a standing indicator whose provider was switched off", () => {
    const idle = { hour: z(), day: z(), week: z() };
    const chips = buildHeaderChips({
      providers: [],
      accounts: {
        byProvider: {},
        byProfile: {},
        providerIds: [],
        switchedOffProviders: ["xai"],
      },
      ollamaTokens: idle,
      grokTokens: idle,
    });

    expect(chips.filter((chip) => chip.family === "Grok")).toHaveLength(0);
  });

  it("leaves a provider the operator has not touched", () => {
    const chips = buildHeaderChips({
      providers: [claudeSnap({ profileId: "anthropic:default" })],
      accounts: {
        ...accountsWithSwitchedOff(),
        providerIds: ["anthropic"],
        switchedOffProviders: [],
      },
      ollamaTokens: null,
      grokTokens: null,
    });

    expect(chips.filter((chip) => chip.family === "Claude")).toHaveLength(1);
  });

  it("shows everything when the gateway sends no such field", () => {
    // An older gateway omits switchedOffProviders entirely; absent must mean
    // "nothing switched off", never "hide everything".
    const chips = buildHeaderChips({
      providers: [claudeSnap({ profileId: "anthropic:default" })],
      accounts: { byProvider: {}, byProfile: {}, providerIds: ["anthropic"] },
      ollamaTokens: null,
      grokTokens: null,
    });

    expect(chips.filter((chip) => chip.family === "Claude")).toHaveLength(1);
  });
});

/**
 * Reported: both ChatGPT accounts switched off, both still in the
 * panel. The family spans two provider ids, so one live `openai` key meant
 * "every account is off" was false and nothing hid -- while the chips
 * themselves are per account and were never filtered individually.
 */
describe("a switched-off account leaves the header even when a sibling stays", () => {
  it("drops both switched-off ChatGPT accounts while an openai key is live", () => {
    const accounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {
        "openai-codex:one": {
          provider: "openai-codex",
          profileSource: "oauth",
          fetchedAt: 0,
          disabled: { until: null, setAt: 1 },
        },
        "openai-codex:two": {
          provider: "openai-codex",
          profileSource: "oauth",
          fetchedAt: 0,
          disabled: { until: null, setAt: 1 },
        },
        "openai:key": { provider: "openai", profileSource: "oauth", fetchedAt: 0 },
      },
      providerIds: ["openai-codex", "openai"],
    };

    const chips = buildHeaderChips({
      providers: [],
      accounts,
      ollamaTokens: null,
      grokTokens: null,
    });

    expect(chips.map((chip) => chip.profileId)).toEqual(["openai:key"]);
  });

  it("still ignores a disable that has lapsed", () => {
    // Nothing sweeps the store, so an expired entry keeps arriving. Reading it
    // by presence would hide an account that came back hours ago.
    const accounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {
        "openai-codex:one": {
          provider: "openai-codex",
          profileSource: "oauth",
          fetchedAt: 0,
          disabled: { until: 1_000, setAt: 1 },
        },
      },
      providerIds: ["openai-codex"],
    };

    const chips = buildHeaderChips({
      providers: [],
      accounts,
      ollamaTokens: null,
      grokTokens: null,
      now: 2_000_000,
    });

    expect(chips.map((chip) => chip.profileId)).toEqual(["openai-codex:one"]);
  });
});

describe("via CLIProxyAPI header chips reflect standard externalCooldown and status", () => {
  it("shows Paused with externalCooldown retryAt and surfaces error status once cooldown expires", () => {
    const now = 1_796_240_000_000;
    const retryAt = now + 11 * 3600_000 + 58 * 60_000;
    const via = {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a7",
      ref: "a7",
      label: "CLIProxyAPI",
    };
    const accounts: ProviderAccountsMap = {
      byProvider: {},
      byProfile: {
        "anthropic:via:cliproxy:a7": {
          provider: "anthropic",
          profileId: "anthropic:via:cliproxy:a7",
          profileSource: "oauth",
          accountKind: "subscription",
          customName: "D4",
          email: "d4@example.com",
          fetchedAt: 0,
          via,
        },
      },
      profiles: {
        "anthropic:via:cliproxy:a7": {
          id: "anthropic:via:cliproxy:a7",
          provider: "anthropic",
          type: "oauth",
          accountKind: "subscription",
          customName: "D4",
          via,
        },
      },
      providerIds: ["anthropic"],
    };

    const providers: ProviderUsageSnapshot[] = [
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a7",
        viaLabel: "CLIProxyAPI",
        status: "active",
        externalCooldown: { until: retryAt, reason: "router_unavailable" },
        windows: [
          { label: "5h", usedPercent: 1 },
          { label: "Week", usedPercent: 82 },
          { label: "Fable 5", usedPercent: 7 },
        ],
      },
    ];

    const [chip] = buildHeaderChips({
      providers,
      accounts,
      ollamaTokens: null,
      grokTokens: null,
      now,
    });
    expect(chip).toBeDefined();
    expect(chip!.family).toBe("Claude");
    expect(chip!.viaLabel).toBe("CLIProxyAPI");
    const cooled = chipCooldown({}, chip!, now);
    expect(cooled).toEqual(
      expect.objectContaining({
        profileId: "anthropic:via:cliproxy:a7",
        until: retryAt,
        reason: "router_unavailable",
      }),
    );
    const state = headerChipTileState(chip!, cooled);
    expect(state).toEqual({ kind: "paused", until: retryAt });
    expect(tileValueText(state)).toBe("Paused");
    expect(tileCaptionText(state, now)).toBe("back in 11h 58m");

    // Once externalCooldown expires, do not show a stale Paused state; an error status surfaces clearly.
    const errorChip = {
      ...chip!,
      provider: { ...providers[0], status: "error" as const, error: "Unavailable in CLIProxyAPI" },
    };
    const expiredCooled = chipCooldown({}, errorChip, retryAt + 1_000);
    expect(expiredCooled).toBeNull();
    expect(resolveHeaderProviderAlert(errorChip, expiredCooled)).toEqual({
      kind: "error",
      error: "Unavailable in CLIProxyAPI",
    });
  });
});
