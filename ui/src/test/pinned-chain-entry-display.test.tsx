/** @vitest-environment jsdom */

import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import { AccountStatusBadge } from "@/components/provider-detail/account-status-badge";
import { ChainRefs } from "@/components/settings/RoutingSection";
import { headerChipTileState } from "@/components/shell/provider-status/tile-state";
import { buildWhatDecidesTrace } from "@/components/settings/what-decides-trace";
import { formatChainRefDisplay } from "@/lib/chainEntryDisplay";
import { formatModelRefLabel } from "@/lib/chatModelNotices";
import { harnessModelLabel } from "@/lib/harness-model-label";
import { resolveChainEntryState } from "@/lib/modelAvailability";
import { chainEntryAccountKind } from "@/lib/providerAccountKind";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";

const FOLDED_NEON: ModelChoice = {
  provider: "google-antigravity",
  id: "gemini-4-neon",
  name: "Gemini 4 Neon",
  foldedIds: ["gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh"],
  effort: { levels: ["low", "medium", "high", "xhigh"], native: "low", default: "high" },
};

const CARBON: ModelChoice = {
  provider: "google-antigravity",
  id: "gemini-4-carbon",
  name: "Gemini 4 Carbon",
  effort: { levels: ["low", "medium", "high"], native: "low", default: "high" },
};

const VIA_D2: ProviderMeta = {
  id: "google-antigravity:via:cliproxy:a8",
  provider: "google-antigravity",
  source: "profile",
  type: "api_key",
  accountKind: "subscription",
  billing: "in_your_plan",
  customName: "D2",
  via: {
    adapter: "cliproxy",
    connectionProfileId: "cliproxy:default",
    prefix: "a8",
    ref: "a1b2c3d4e5f60718",
    label: "CLIProxyAPI",
  },
};

const VIA_D1: ProviderMeta = {
  id: "google-antigravity:via:cliproxy:a2",
  provider: "google-antigravity",
  source: "profile",
  type: "api_key",
  accountKind: "subscription",
  billing: "in_your_plan",
  customName: "D1",
  via: {
    adapter: "cliproxy",
    connectionProfileId: "cliproxy:default",
    prefix: "a2",
    ref: "a102b3c4d5e6f708",
    label: "CLIProxyAPI",
  },
};

const PINNED_CHAIN = [
  "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8[high]",
  "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a2[high]",
  "google-antigravity/gemini-4-carbon@google-antigravity:via:cliproxy:a8[high]",
  "google-antigravity/gemini-4-carbon@google-antigravity:via:cliproxy:a2[high]",
];

describe("pinned @profileId chain entry display on Routing & Models", () => {
  it("renders clean model names, distinct human account subtitles, and enabled effort buttons in ModelRoutingEditor", () => {
    const { container } = render(
      <ModelRoutingEditor
        modelList={PINNED_CHAIN}
        onChange={vi.fn()}
        connectedModels={[FOLDED_NEON, CARBON]}
        connectedProviders={[VIA_D2, VIA_D1]}
      />,
    );

    const rows = [...container.querySelectorAll<HTMLElement>("[data-routing-row]")];
    expect(rows).toHaveLength(4);

    // Clean effort-free catalogue names, distinct accounts (D2 vs D1), zero internal via/profile leaks.
    expect(rows[0]).toHaveTextContent("Gemini 4 Neon");
    expect(rows[0]).toHaveTextContent("D2 · via CLIProxyAPI");
    expect(rows[1]).toHaveTextContent("Gemini 4 Neon");
    expect(rows[1]).toHaveTextContent("D1 · via CLIProxyAPI");
    expect(rows[2]).toHaveTextContent("Gemini 4 Carbon");
    expect(rows[2]).toHaveTextContent("D2 · via CLIProxyAPI");
    expect(rows[3]).toHaveTextContent("Gemini 4 Carbon");
    expect(rows[3]).toHaveTextContent("D1 · via CLIProxyAPI");

    const allText = container.textContent ?? "";
    expect(allText).not.toMatch(/Xhigh/i);
    expect(allText).not.toMatch(/@google/i);
    expect(allText).not.toMatch(/via:cliproxy/i);

    // Every Effort button is enabled because resolveModel stripped @profileId and matched foldedIds.
    const effortButtons = rows.map((row) => row.querySelector<HTMLButtonElement>("[data-effort-button]")!);
    expect(effortButtons).toHaveLength(4);
    for (const button of effortButtons) {
      expect(button).not.toBeDisabled();
      expect(button).toHaveTextContent("High");
    }
  });

  it("preserves @profileId when changing or clearing effort via EffortButton", () => {
    const onChange = vi.fn();
    const { container } = render(
      <ModelRoutingEditor
        modelList={PINNED_CHAIN.slice(0, 2)}
        onChange={onChange}
        connectedModels={[FOLDED_NEON, CARBON]}
        connectedProviders={[VIA_D2, VIA_D1]}
      />,
    );

    const rows = [...container.querySelectorAll<HTMLElement>("[data-routing-row]")];
    const row0Effort = rows[0].querySelector<HTMLButtonElement>("[data-effort-button]")!;
    fireEvent.click(row0Effort);

    const radioGroup = screen.getByRole("radiogroup", { name: "Effort for Gemini 4 Neon" });
    fireEvent.click(within(radioGroup).getByRole("radio", { name: /^Medium/ }));

    expect(onChange).toHaveBeenLastCalledWith([
      "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8[medium]",
      "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a2[high]",
    ]);

    // Clearing effort ("Use the default") strips [high] while keeping @google-antigravity:via:cliproxy:a8 intact.
    fireEvent.click(screen.getByRole("button", { name: "Use the default" }));
    expect(onChange).toHaveBeenLastCalledWith([
      "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a8",
      "google-antigravity/gemini-4-neon-xhigh@google-antigravity:via:cliproxy:a2[high]",
    ]);
  });

  it("falls back cleanly to via CLIProxyAPI without leaking raw ids when account is unnamed or models are empty", () => {
    const unnamedVia: ProviderMeta = {
      id: "google-antigravity:via:cliproxy:a8",
      provider: "google-antigravity",
      source: "profile",
      type: "api_key",
      accountKind: "subscription",
      via: { adapter: "cliproxy", label: "CLIProxyAPI" },
    };

    const { container } = render(
      <ModelRoutingEditor
        modelList={[PINNED_CHAIN[0]]}
        onChange={vi.fn()}
        connectedModels={[]}
        connectedProviders={[unnamedVia]}
      />,
    );

    expect(container.textContent).toContain("Gemini 4 Neon");
    expect(container.textContent).toContain("Google Antigravity · via CLIProxyAPI");
    expect(container.textContent).not.toMatch(/Xhigh/i);
    expect(container.textContent).not.toMatch(/via:cliproxy/i);
    expect(container.textContent).not.toContain("@");
  });

  it("formats @profileId entries cleanly in ChainRefs while preserving plain refs", () => {
    const models = [FOLDED_NEON, CARBON];
    const providers = [VIA_D2, VIA_D1];
    const { container } = render(
      <span>
        <ChainRefs
          refs={[PINNED_CHAIN[0], PINNED_CHAIN[3], "openai/gpt-5.3[low]"]}
          accountKindOf={(raw) => chainEntryAccountKind(raw, { models, rows: providers })}
          models={models}
          providers={providers}
        />
      </span>,
    );

    expect(container.textContent).toBe(
      "Gemini 4 Neon (D2 · via CLIProxyAPI) [high]Subscription → Gemini 4 Carbon (D1 · via CLIProxyAPI) [high]Subscription → openai/gpt-5.3[low]",
    );
    expect(container.textContent).not.toMatch(/via:cliproxy/i);
    expect(container.textContent).not.toMatch(/xhigh/i);

    // Even when models/providers are omitted, pinned @profileId entries never leak raw ids or effort words.
    expect(formatChainRefDisplay(PINNED_CHAIN[0])).toBe("Gemini 4 Neon (via CLIProxyAPI) [high]");
  });

  it("strips @profileId, [level], and effort words in formatModelRefLabel, harnessModelLabel, availability, and trace", () => {
    expect(formatModelRefLabel(PINNED_CHAIN[0])).toBe("Gemini 4 Neon");
    expect(harnessModelLabel(PINNED_CHAIN[0], [FOLDED_NEON])).toBe("Gemini 4 Neon");

    const state = resolveChainEntryState({
      ref: PINNED_CHAIN[0],
      models: [FOLDED_NEON],
      flags: [{ modelKey: "google-antigravity/gemini-4-neon", reason: "operator_ignored" }],
      now: Date.now(),
    });
    expect(state.blocked).toBe(true);
    expect(state.summary).toBe("ignored");

    const trace = buildWhatDecidesTrace({
      route: {
        primary: { provider: "google-antigravity", model: "gemini-4-neon" },
        fallbacks: [PINNED_CHAIN[1]],
        source: "default",
        passedOver: [
          {
            ref: PINNED_CHAIN[0],
            reason: "flagged_unavailable",
            why: "Account temporarily cooling",
          },
        ],
      },
      table: { default: { models: [PINNED_CHAIN[0], PINNED_CHAIN[1]] } },
      pools: [],
      connectedModels: [FOLDED_NEON, CARBON],
      unavailable: [],
    });

    expect(trace.skipped[0]?.modelLabel).toBe("Gemini 4 Neon");
    expect(JSON.stringify(trace.skipped.map((s) => s.modelLabel))).not.toMatch(/via:cliproxy|@|Xhigh/i);
  });

  it("renders amber model-scoped cooldown pill and honest tooltip without claiming account is skipped", () => {
    const now = new Date(2026, 10, 17, 9, 0, 0).getTime();
    const fiveDaysMs = 5 * 24 * 60 * 60_000;

    const { container, rerender } = render(
      <AccountStatusBadge
        profileId="google-antigravity:via:cliproxy:a8"
        cooldown={{
          reason: "model_cooldown",
          until: now + fiveDaysMs,
          scope: "model",
          models: ["claude-opus-5-5"],
        }}
        nowMs={now}
        formatRemaining={() => "5d"}
      />,
    );

    const modelBadge = container.querySelector('[data-cooldown-scope="model"]') as HTMLElement;
    expect(modelBadge).not.toBeNull();
    expect(modelBadge).toHaveTextContent("1 model cooling");
    expect(modelBadge.className).toContain("amber");
    expect(modelBadge.className).not.toContain("bg-destructive");
    expect(modelBadge.getAttribute("title")).toMatch(
      /^claude-opus-5-5 cooling until .+; other models still serve\.$/,
    );
    expect(modelBadge.getAttribute("title")).not.toContain("Routing is skipping this account");

    // Header tile keeps showing healthy 38% Gemini usage meter instead of greying out as Paused.
    const tileState = headerChipTileState(
      {
        key: "google-antigravity:via:cliproxy:a8",
        family: "google-antigravity",
        providerId: "google-antigravity",
        profileId: "google-antigravity:via:cliproxy:a8",
        name: "D2",
        percents: [38],
        max: 38,
        tokenUsage: null,
        account: null,
        provider: {
          provider: "google-antigravity",
          displayName: "Google Antigravity",
          profileId: "google-antigravity:via:cliproxy:a8",
          windows: [{ label: "Gemini", usedPercent: 38 }],
        },
      },
      {
        profileId: "google-antigravity:via:cliproxy:a8",
        provider: "google-antigravity",
        label: "via:cliproxy:a8",
        reason: "model_cooldown",
        until: now + fiveDaysMs,
        scope: "model",
        models: ["claude-opus-5-5"],
      },
    );
    expect(tileState).toEqual({ kind: "meter", percent: 38, label: "Gemini" });

    // Legacy account-wide cooldown (no scope/models) remains red "Cooling 5d" + "Routing is skipping this account."
    rerender(
      <AccountStatusBadge
        profileId="google-antigravity:via:cliproxy:a8"
        cooldown={{
          reason: "weekly-limit",
          until: now + fiveDaysMs,
        }}
        nowMs={now}
        formatRemaining={() => "5d"}
      />,
    );
    const accountBadge = container.querySelector('[data-cooldown-scope="account"]') as HTMLElement;
    expect(accountBadge).not.toBeNull();
    expect(accountBadge).toHaveTextContent("Cooling 5d");
    expect(accountBadge.className).toContain("bg-destructive");
    expect(accountBadge.getAttribute("title")).toContain("Routing is skipping this account.");
  });
});
