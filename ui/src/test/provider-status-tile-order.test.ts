/**
 * The provider panel's tile order (Frank, 2026-11-15): one list in four parts, each in the usual order. Active
 * accounts whose provider supplies usage, then active ones whose provider does not, then the inactive ones the same
 * way round.
 */
import { describe, expect, it } from "vitest";
import { headerChipSuppliesUsage, type HeaderChip } from "@/components/shell/provider-status/header-chips";
import {
  orderChipsActiveFirst,
  tileOrderParts,
  tileStateIsActive,
} from "@/components/shell/provider-status/tile-order";
import type { HeaderTileState } from "@/components/shell/provider-status/tile-state";

function chip(key: string, family: HeaderChip["family"], countsTokens?: true): HeaderChip {
  return { key, family, provider: null, percents: [], max: 0, tokenUsage: null, account: null, ...(countsTokens ? { countsTokens } : {}) };
}

const FUTURE = Date.now() + 60_000;

describe("which tiles count as active", () => {
  it("is an account in use and available: a meter, a token count, a balance or no limits", () => {
    const active: HeaderTileState[] = [
      { kind: "meter", percent: 85, label: "5h" },
      { kind: "tokens", count: 12_400 },
      { kind: "balance", amount: "$4.20" },
      { kind: "no-limits" },
    ];
    for (const state of active) expect(tileStateIsActive(state), state.kind).toBe(true);
  });

  it("is never paused, not read yet, idle, signed out or failing", () => {
    const inactive: HeaderTileState[] = [
      { kind: "paused", until: FUTURE },
      { kind: "waiting" },
      { kind: "idle" },
      { kind: "signed-out" },
      { kind: "problem", title: "API key rejected" },
    ];
    for (const state of inactive) expect(tileStateIsActive(state), state.kind).toBe(false);
  });
});

describe("which providers supply usage", () => {
  it("is every family read from a usage snapshot, never Ollama, and Grok only as an xAI sign-in's meter", () => {
    for (const family of ["Claude", "ChatGPT", "Kimi Code", "Kimi API", "Grok"] as const) {
      expect(headerChipSuppliesUsage({ family }), family).toBe(true);
    }
    expect(headerChipSuppliesUsage({ family: "Ollama" })).toBe(false);
    // Grok's token-count tile (an API key, or a sign-in not read yet) counts tokens, not usage.
    expect(headerChipSuppliesUsage({ family: "Grok", countsTokens: true })).toBe(false);
  });
});

describe("orderChipsActiveFirst", () => {
  // The usual order, as the operator set it: providers, then each provider's accounts.
  const usual = [
    chip("sent", "Claude"), // paused, back in 2d 20h
    chip("grok", "Grok", true), // tokens today
    chip("d3", "Claude"), // 85%
    chip("ollama", "Ollama", true), // idle
    chip("me", "Claude"), // idle
    chip("chatgpt", "ChatGPT"), // 31%
    chip("fresh", "Claude"), // not read yet: a provider that supplies usage, whatever is showing
    chip("kimi-api", "Kimi API"), // a balance
  ];
  const states: Record<string, HeaderTileState> = {
    sent: { kind: "paused", until: FUTURE },
    grok: { kind: "tokens", count: 12_400 },
    d3: { kind: "meter", percent: 85, label: "5h" },
    ollama: { kind: "idle" },
    me: { kind: "idle" },
    chatgpt: { kind: "meter", percent: 31, label: "5h" },
    fresh: { kind: "waiting" },
    "kimi-api": { kind: "balance", amount: "$4.20" },
  };

  it("puts the four parts in one list, each part in the usual order", () => {
    const ordered = orderChipsActiveFirst(usual, tileOrderParts(usual, states)).map((each) => each.key);
    expect(ordered).toEqual([
      // Active, supplies usage.
      "d3",
      "chatgpt",
      "kimi-api",
      // Active, no usage.
      "grok",
      // Inactive, supplies usage.
      "sent",
      "me",
      "fresh",
      // Inactive, no usage.
      "ollama",
    ]);
  });

  it("leaves the usual order alone when every account is in the same part", () => {
    const idle = Object.fromEntries(usual.map((each) => [each.key, { kind: "idle" } as HeaderTileState]));
    const claudes = usual.filter((each) => each.family === "Claude");
    expect(orderChipsActiveFirst(claudes, tileOrderParts(claudes, idle))).toEqual(claudes);
  });

  it("sorts a tile with no part yet last", () => {
    const ordered = orderChipsActiveFirst([chip("new", "Claude"), chip("d3", "Claude")], { d3: 2 });
    expect(ordered.map((each) => each.key)).toEqual(["d3", "new"]);
  });
});
