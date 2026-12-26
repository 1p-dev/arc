import { describe, expect, it } from "vitest";
import {
  mapProfileId,
  retargetChain,
  retargetChainEntry,
  retargetHarnessPool,
  retargetKindSeed,
  retargetProviderOrder,
  retargetRowKey,
  type RetargetIds,
} from "./refs.js";
import { retargetSessionEntry } from "./session-entry.js";
import { chatPlaceOf } from "./types.js";

const IDS: RetargetIds = {
  from: "1p-provider",
  to: "player-one-provider",
  targetProfiles: ["player-one-provider:default"],
};
const NO_ACCOUNT: RetargetIds = { ...IDS, targetProfiles: [] };
const TWO_ACCOUNTS: RetargetIds = { ...IDS, targetProfiles: ["player-one-provider:work", "player-one-provider:home"] };

describe("retarget refs", () => {
  it("moves a chain entry, keeping its level, and leaves other providers alone", () => {
    expect(retargetChainEntry(IDS, "1p-provider/claude-opus-5-5[high]")).toBe(
      "player-one-provider/claude-opus-5-5[high]",
    );
    expect(retargetChainEntry(IDS, "1p-provider/claude-opus-5-5")).toBe("player-one-provider/claude-opus-5-5");
    expect(retargetChainEntry(IDS, "1p-provider-openai/gemini-4-neon")).toBeUndefined();
    expect(retargetChainEntry(IDS, "anthropic/claude-opus-5-5")).toBeUndefined();
    expect(retargetChainEntry(IDS, "1p-provider/claude-opus-5-5[nonsense]")).toBeUndefined();
  });

  it("keeps an account suffix the target has, and drops one it does not", () => {
    expect(retargetChainEntry(IDS, "1p-provider/m@default[low]")).toBe("player-one-provider/m@default[low]");
    expect(retargetChainEntry(IDS, "1p-provider/m@1p-provider:default")).toBe(
      "player-one-provider/m@player-one-provider:default",
    );
    expect(retargetChainEntry(TWO_ACCOUNTS, "1p-provider/m@1p-provider:default")).toBe("player-one-provider/m");
    expect(retargetChainEntry(IDS, "1p-provider/m@work")).toBe("player-one-provider/m");
  });

  it("drops an entry whose target is already in the chain", () => {
    expect(retargetChain(IDS, ["player-one-provider/m[high]", "1p-provider/m[low]", "x/y"])).toEqual([
      "player-one-provider/m[high]",
      "x/y",
    ]);
    expect(retargetChain(IDS, ["x/y"])).toBeUndefined();
  });

  it("preserves harness preferences and keeps repeated models on different harnesses", () => {
    expect(retargetChainEntry(IDS, "1p-provider/m@default[high,harness=claude]")).toBe(
      "player-one-provider/m@default[high,harness=claude]",
    );
    expect(retargetChainEntry(IDS, "1p-provider/m[harness=bogus]")).toBeUndefined();
    expect(
      retargetChain(IDS, [
        "player-one-provider/m[high,harness=claude]",
        "1p-provider/m[low,harness=claude]",
        "1p-provider/m[low,harness=arc]",
      ]),
    ).toEqual(["player-one-provider/m[high,harness=claude]", "player-one-provider/m[low,harness=arc]"]);
  });

  it("puts the target in the old connection's place in the provider order", () => {
    expect(retargetProviderOrder(IDS, ["anthropic", "1p-provider", "xai"])).toEqual([
      "anthropic",
      "player-one-provider",
      "xai",
    ]);
    expect(retargetProviderOrder(IDS, ["player-one-provider", "1p-provider"])).toEqual(["player-one-provider"]);
    expect(retargetProviderOrder(IDS, ["anthropic"])).toBeUndefined();
  });

  it("moves a kind's row key, provider or model", () => {
    expect(retargetRowKey(IDS, "1p-provider")).toBe("player-one-provider");
    expect(retargetRowKey(IDS, "1p-provider/m")).toBe("player-one-provider/m");
    expect(retargetRowKey(IDS, "anthropic/m")).toBeUndefined();
  });

  it("maps an account by label, else to the target's only account, else to none", () => {
    expect(mapProfileId(IDS, "1p-provider:default")).toBe("player-one-provider:default");
    expect(mapProfileId(TWO_ACCOUNTS, "1p-provider:work")).toBe("player-one-provider:work");
    expect(mapProfileId(TWO_ACCOUNTS, "1p-provider:default")).toBeUndefined();
    // The target's only account takes any label's place.
    expect(mapProfileId({ ...IDS, targetProfiles: ["player-one-provider:main"] }, "1p-provider:default")).toBe(
      "player-one-provider:main",
    );
    expect(mapProfileId(NO_ACCOUNT, "1p-provider:default")).toBeUndefined();
  });

  it("keeps a harness pool's taken-out account out, with every target account in its place", () => {
    expect(retargetHarnessPool(TWO_ACCOUNTS, { accounts: [], out: ["1p-provider:default", "anthropic:x"] })).toEqual({
      accounts: [],
      out: ["player-one-provider:work", "player-one-provider:home", "anthropic:x"],
    });
  });

  it("leaves a pool alone when the target has no account, so the old account stays out", () => {
    expect(retargetHarnessPool(NO_ACCOUNT, { accounts: [], out: ["1p-provider:default"] })).toBeUndefined();
  });

  it("keeps an entry of the taken-out list that is no account id, so the damage still shows", () => {
    expect(retargetHarnessPool(IDS, { accounts: [], out: ["1p-provider:default", 7] })).toEqual({
      accounts: [],
      out: ["player-one-provider:default", 7],
    });
  });

  it("moves a kind's seed marker with the config pick it records", () => {
    expect(retargetKindSeed(IDS, "1p-provider/m|anthropic/x")).toBe("player-one-provider/m|anthropic/x");
    expect(retargetKindSeed(IDS, "1p-provider")).toBe("player-one-provider");
    expect(retargetKindSeed(IDS, "anthropic/x")).toBeUndefined();
  });

  it("moves a pooled account without its yes, so one that can bill asks again", () => {
    const pool = {
      accounts: [{ profileId: "1p-provider:default", yes: { at: 1, via: "page", phrase: "pay-per-use" } }],
      reporting: "off",
    };
    expect(retargetHarnessPool(IDS, pool)).toEqual({
      accounts: [{ profileId: "player-one-provider:default" }],
      reporting: "off",
    });
    expect(retargetHarnessPool(NO_ACCOUNT, pool)).toBeUndefined();
    expect(retargetHarnessPool(IDS, { accounts: [{ profileId: "anthropic:x" }] })).toBeUndefined();
  });
});

describe("retarget target account place", () => {
  it("reads an account with no chat place stored as routable, as routing does", () => {
    expect(chatPlaceOf(undefined)).toBe("routable");
    expect(chatPlaceOf("routable")).toBe("routable");
    expect(chatPlaceOf("not_routable")).toBe("not_routable");
  });
});

describe("retarget session entry", () => {
  it("clears an account the target cannot match, with its source and count", () => {
    const moved = retargetSessionEntry(
      NO_ACCOUNT,
      {
        sessionId: "s",
        updatedAt: 1,
        providerOverride: "1p-provider",
        modelOverride: "claude-opus-5-5",
        authProfileOverride: "1p-provider:default",
        authProfileOverrideSource: "user",
        authProfileOverrideCompactionCount: 2,
      },
      "chat k",
    );
    expect(moved?.next).toEqual({
      sessionId: "s",
      updatedAt: 1,
      providerOverride: "player-one-provider",
      modelOverride: "claude-opus-5-5",
    });
    expect(moved?.references.find((ref) => ref.kind === "chat-account")?.after).toBeNull();
  });

  it("moves a provider/model pin with no provider beside it", () => {
    const moved = retargetSessionEntry(IDS, { sessionId: "s", updatedAt: 1, modelOverride: "1p-provider/m" }, "chat k");
    expect(moved?.next.modelOverride).toBe("player-one-provider/m");
  });

  it("leaves an entry that names nothing of the old connection", () => {
    expect(
      retargetSessionEntry(
        IDS,
        { sessionId: "s", updatedAt: 1, providerOverride: "anthropic", modelOverride: "m" },
        "chat k",
      ),
    ).toBeUndefined();
  });
});
