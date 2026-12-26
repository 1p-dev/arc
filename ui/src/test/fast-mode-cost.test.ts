// What the chat's Fast switch says it costs. The words are the runtime's too (`/fast on` answers with them), and a
// price is named only where every account the chat may run on agrees.

import { describe, expect, it } from "vitest";
import { FAST_MODE_COST_LINES, fastModeCostLine, fastModeHasEffect } from "@/lib/fastModeCost";
import type { ProviderMeta } from "@/monitors/hooks";

type ChatFastModeModule = { FAST_MODE_COST_LINES: Record<string, string> };

// Loaded through import.meta.glob, as call-turn-pause.test.ts loads the gateway's pauses: Vite may read a file outside
// ui/ that way, and the UI's type-check does not follow it.
const RUNTIME = Object.values(
  import.meta.glob<ChatFastModeModule>("../../../runtime/src/config/sessions/chat-fast-mode.ts", { eager: true }),
);

const account = (
  provider: string,
  kind: ProviderMeta["accountKind"],
  extra: Partial<ProviderMeta> = {},
): ProviderMeta => ({
  id: `${provider}:${kind ?? "none"}`,
  provider,
  source: "profile",
  type: kind === "subscription" ? "oauth" : "api_key",
  ...(kind ? { accountKind: kind } : {}),
  ...extra,
});

describe("the words", () => {
  it("are the ones the runtime answers /fast on with", () => {
    expect(RUNTIME, "runtime/src/config/sessions/chat-fast-mode.ts has moved: re-point this glob").toHaveLength(1);
    expect(RUNTIME[0]!.FAST_MODE_COST_LINES).toEqual(FAST_MODE_COST_LINES);
  });
});

describe("fastModeHasEffect", () => {
  it("is false on a Claude plan alone", () => {
    for (const [name, line] of Object.entries(FAST_MODE_COST_LINES)) {
      expect(fastModeHasEffect(line), name).toBe(name !== "claudePlan");
    }
  });
});

describe("fastModeCostLine", () => {
  it("says twice the price on an OpenAI or Anthropic API key", () => {
    for (const provider of ["openai", "anthropic"]) {
      expect(fastModeCostLine(provider, [account(provider, "api")]), provider).toBe(
        "Fast answers sooner and costs twice the price.",
      );
    }
  });

  it("says a ChatGPT plan is used up faster, and what an API key would cost", () => {
    expect(fastModeCostLine("openai-codex", [account("openai-codex", "subscription")])).toBe(
      "Fast answers sooner and uses up your plan faster. On an API key it costs twice the price.",
    );
  });

  it("says Fast has no effect on a Claude plan", () => {
    expect(fastModeCostLine("anthropic", [account("anthropic", "subscription")])).toBe(
      "Fast has no effect on a Claude plan. It needs an API key.",
    );
  });

  it("never says twice while the account's kind is unknown", () => {
    const unknown = "Fast answers sooner and can cost more.";
    expect(fastModeCostLine("openai", [])).toBe(unknown);
    expect(fastModeCostLine("openai", undefined)).toBe(unknown);
    expect(fastModeCostLine("openai", [account("anthropic", "api")])).toBe(unknown);
    expect(fastModeCostLine("anthropic", [account("anthropic", undefined, { type: "token" })])).toBe(unknown);
    expect(fastModeCostLine(null, [account("openai", "api")])).toBe(unknown);
  });

  it("can cost more with a Claude sign-in beside an Anthropic key, whichever comes first", () => {
    const rows = [account("anthropic", "subscription"), account("anthropic", "api")];
    expect(fastModeCostLine("anthropic", rows)).toBe(FAST_MODE_COST_LINES.unknown);
    expect(fastModeCostLine("anthropic", [...rows].reverse())).toBe(FAST_MODE_COST_LINES.unknown);
  });

  it("can cost more on a router, a custom connection and Player One Provider, whatever their kind", () => {
    for (const provider of ["cliproxy", "my-router", "player-one-provider"]) {
      for (const kind of ["api", "subscription", "included"] as const) {
        expect(fastModeCostLine(provider, [account(provider, kind)]), `${provider} ${kind}`).toBe(
          FAST_MODE_COST_LINES.unknown,
        );
      }
    }
  });

  it("can cost more when one of the provider's accounts is behind a router", () => {
    const via = { adapter: "cliproxy", label: "My router" };
    expect(fastModeCostLine("openai-codex", [account("openai-codex", "subscription", { via })])).toBe(
      FAST_MODE_COST_LINES.unknown,
    );
    expect(fastModeCostLine("openai", [account("openai", "api"), account("openai", "api", { via })])).toBe(
      FAST_MODE_COST_LINES.unknown,
    );
  });

  it("can cost more on a ChatGPT plan that bills past its allowance, and still has no effect on a Claude plan", () => {
    const billing = "plan_can_cost_extra";
    expect(fastModeCostLine("openai-codex", [account("openai-codex", "subscription", { billing })])).toBe(
      FAST_MODE_COST_LINES.unknown,
    );
    expect(fastModeCostLine("anthropic", [account("anthropic", "subscription", { billing })])).toBe(
      FAST_MODE_COST_LINES.claudePlan,
    );
  });

  it("leaves out an environment key, which calls no provider", () => {
    const env: ProviderMeta = { id: "env:KEY", provider: "anthropic", source: "env" };
    expect(fastModeCostLine("anthropic", [account("anthropic", "subscription"), env])).toBe(
      FAST_MODE_COST_LINES.claudePlan,
    );
  });
});
