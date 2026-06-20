import { describe, expect, it } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import type { ProviderAccountsMap, ProviderUsageSnapshot } from "@/gateway/jobsApi";
import {
  clearAccountCooldown,
  indexAccountCooldowns,
  loadProviderCooldowns,
} from "@/gateway/providerUsage";
import { buildHeaderChips, cooldownForChip, formatRemaining } from "./Layout";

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
    };

    const chips = buildHeaderChips({ providers, accounts, ollamaTokens: null, grokTokens: null });
    const claude = chips.filter((c) => c.family === "Claude");

    // Two chips, one per account, distinguished by profileId (the React key) --
    // the account itself is carried for the dropdown, but no email is shown on
    // the chip.
    expect(claude).toHaveLength(2);
    expect(claude.map((c) => c.key).sort()).toEqual(["anthropic:default", "anthropic:work"]);
    expect(claude.find((c) => c.profileId === "anthropic:work")?.account?.email).toBe("work@acme.io");

    // ChatGPT has no snapshot yet -> no placeholder chip. Ollama/Grok always
    // show (local providers, standing indicators) regardless of usage.
    expect(chips.filter((c) => c.family === "ChatGPT")).toHaveLength(0);
    expect(chips.filter((c) => c.family === "Ollama")).toHaveLength(1);
    expect(chips.filter((c) => c.family === "Grok")).toHaveLength(1);
  });

  it("no provider usage -> no Claude/ChatGPT chips, but Ollama/Grok always present", () => {
    const chips = buildHeaderChips({ providers: [], accounts: null, ollamaTokens: null, grokTokens: null });
    expect(chips.filter((c) => c.family === "Claude")).toHaveLength(0);
    expect(chips.filter((c) => c.family === "ChatGPT")).toHaveLength(0);
    expect(chips.filter((c) => c.family === "Ollama")).toHaveLength(1);
    expect(chips.filter((c) => c.family === "Grok")).toHaveLength(1);
  });

  it("Ollama/Grok always render and carry their token aggregate (active or idle)", () => {
    const idle = { hour: z(), day: z(), week: z() };
    const active = { hour: z(), day: { totalTokens: 1234, sessionCount: 2 }, week: z() };

    const chips = buildHeaderChips({ providers: [], accounts: null, ollamaTokens: idle, grokTokens: active });
    const ollama = chips.find((c) => c.family === "Ollama");
    const grok = chips.find((c) => c.family === "Grok");
    expect(ollama?.tokenUsage).toBe(idle);
    expect(grok?.tokenUsage?.day.totalTokens).toBe(1234);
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
