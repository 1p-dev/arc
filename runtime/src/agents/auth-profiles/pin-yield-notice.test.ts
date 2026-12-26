import { describe, expect, it } from "vitest";
import { formatPinYieldNotice } from "./pin-yield-notice.js";
import type { AuthProfileStore } from "./types.js";

const NOW = Date.UTC(2026, 11, 23, 10, 0, 0);
const store = {
  version: 1,
  profiles: {
    "anthropic:work": { type: "api_key", provider: "anthropic", key: "k" }, // secret-scan-ok: inert unit fixture
    "anthropic:other": { type: "api_key", provider: "anthropic", key: "k" }, // secret-scan-ok: inert unit fixture
  },
  usageStats: { "anthropic:work": { usageCooldownUntil: NOW + 3_600_000, usageCooldownReason: "5h-limit" } },
} as AuthProfileStore;
const move = { store, pinnedProfileId: "anthropic:work", servedProfileId: "anthropic:other", inPool: true, now: NOW };

describe("the line a chat gets when another account serves in place of the named one", () => {
  it("speaks of the routing entry, and of no pin, when an entry named the account", () => {
    const { text, fromLabel, toLabel } = formatPinYieldNotice({ ...move, entryModel: "anthropic/claude-opus-5-5" });
    expect(text).toBe(
      `${fromLabel} hit its limit (resets 11:00 UTC); moved this turn to ${toLabel} in the same pool. The routing entry for anthropic/claude-opus-5-5 names ${fromLabel}, which goes first again when it can serve.`,
    );
  });

  it("names no limit and no reset when an entry's account is out for something else", () => {
    const { text, fromLabel, resetUntil } = formatPinYieldNotice({
      ...move,
      entryModel: "anthropic/claude-opus-5-5",
      unavailable: true,
    });
    expect(text).toContain(`${fromLabel} is unavailable right now; moved this turn to`);
    expect(text).not.toContain("limit");
    expect(resetUntil).toBeUndefined();
  });

  it("gives a sandboxed session stand-ins for an entry's accounts, and the operator the names", () => {
    const { text, operatorText, fromLabel, toLabel } = formatPinYieldNotice({
      ...move,
      entryModel: "anthropic/claude-opus-5-5",
      servedModel: "openrouter/z-ai/glm-5",
      standIns: { from: "account-1", to: "account-2", providerLabel: "Claude" },
    });
    const names = formatPinYieldNotice(move);
    expect(text).toBe(
      "The Claude account (account-1) hit its limit (resets 11:00 UTC); moved this turn to openrouter/z-ai/glm-5 on another account (account-2). The routing entry for anthropic/claude-opus-5-5 names account-1, which goes first again when it can serve.",
    );
    expect([fromLabel, toLabel]).toEqual(["account-1", "account-2"]);
    expect(operatorText).toContain(`${names.fromLabel} hit its limit`);
    expect(operatorText).toContain(`openrouter/z-ai/glm-5 on ${names.toLabel}. The routing entry`);
  });

  it("names the model too when the turn moved to another one", () => {
    const { text, toLabel } = formatPinYieldNotice({
      ...move,
      entryModel: "anthropic/claude-opus-5-5",
      servedModel: "openrouter/z-ai/glm-5",
    });
    expect(text).toContain(`moved this turn to openrouter/z-ai/glm-5 on ${toLabel}. The routing entry`);
  });

  it("speaks of the pin when a person named the account", () => {
    const { text, fromLabel } = formatPinYieldNotice(move);
    expect(text).toContain(`in the same pool. Your pin stays on ${fromLabel}.`);
  });
});
