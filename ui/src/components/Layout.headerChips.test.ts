import { describe, expect, it } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import type { ProviderAccountsMap, ProviderUsageSnapshot } from "@/gateway/jobsApi";
import {
  clearAccountCooldown,
  indexAccountCooldowns,
  loadProviderCooldowns,
} from "@/gateway/providerUsage";
import { buildHeaderChips, cooldownForChip, maskEmail } from "./Layout";

const z = () => ({ totalTokens: 0, sessionCount: 0 });

const claudeSnap = (over: Partial<ProviderUsageSnapshot>): ProviderUsageSnapshot => ({
  provider: "anthropic",
  displayName: "Claude",
  windows: [{ label: "5h", usedPercent: 42 }],
  ...over,
});

describe("buildHeaderChips (per-account header fan-out)", () => {
  it("renders one Claude chip per account, masked labels, profileId keys", () => {
    const providers = [
      claudeSnap({
        profileId: "anthropic:default",
        accountLabel: "primary@example.com",
        windows: [{ label: "5h", usedPercent: 42 }],
      }),
      claudeSnap({
        profileId: "anthropic:work",
        accountLabel: "work@acme.io",
        windows: [{ label: "5h", usedPercent: 7 }],
      }),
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

    expect(claude).toHaveLength(2);
    expect(claude.map((c) => c.key).sort()).toEqual(["anthropic:default", "anthropic:work"]);
    expect(claude.find((c) => c.profileId === "anthropic:default")?.accountLabel).toBe("p•••@example.com");
    expect(claude.find((c) => c.profileId === "anthropic:work")?.accountLabel).toBe("w•••@acme.io");

    // No zero-state placeholders: families/providers with no usage yet (ChatGPT,
    // Ollama, Grok here) contribute NO chips -- they fade in only when available.
    expect(chips.filter((c) => c.family === "ChatGPT")).toHaveLength(0);
    expect(chips.filter((c) => c.family === "Ollama")).toHaveLength(0);
    expect(chips.filter((c) => c.family === "Grok")).toHaveLength(0);
  });

  it("a single account keeps the clean, unlabelled look", () => {
    const chips = buildHeaderChips({
      providers: [claudeSnap({ profileId: "anthropic:default", accountLabel: "solo@example.com" })],
      accounts: null,
      ollamaTokens: null,
      grokTokens: null,
    });
    const claude = chips.filter((c) => c.family === "Claude");
    expect(claude).toHaveLength(1);
    expect(claude[0]?.accountLabel).toBeUndefined();
  });

  it("no usage yet -> NO chips (nothing renders until indicators are available)", () => {
    const chips = buildHeaderChips({ providers: [], accounts: null, ollamaTokens: null, grokTokens: null });
    expect(chips).toHaveLength(0);
  });

  it("Ollama/Grok appear only once they have 24h usage", () => {
    const idle = { hour: z(), day: z(), week: z() };
    const active = { hour: z(), day: { totalTokens: 1234, sessionCount: 2 }, week: z() };

    expect(
      buildHeaderChips({ providers: [], accounts: null, ollamaTokens: idle, grokTokens: null }),
    ).toHaveLength(0);

    const chips = buildHeaderChips({ providers: [], accounts: null, ollamaTokens: active, grokTokens: null });
    expect(chips.filter((c) => c.family === "Ollama")).toHaveLength(1);
    expect(chips.filter((c) => c.family === "Grok")).toHaveLength(0);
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

describe("maskEmail", () => {
  it("masks the local part, leaves non-emails and empties alone", () => {
    expect(maskEmail("dave@gmail.com")).toBe("d•••@gmail.com");
    expect(maskEmail(undefined)).toBeUndefined();
    expect(maskEmail("Claude Pro")).toBe("Claude Pro");
  });
});
