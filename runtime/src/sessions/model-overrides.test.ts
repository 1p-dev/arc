import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../config/sessions.js";
import { isSpawnedAccountPin } from "../config/sessions/account-pin-source.js";
import {
  applyModelOverrideToSessionEntry,
  applyModelRefOverrideToSessionEntry,
  dropThinkingLevelDisplacedByPromotion,
} from "./model-overrides.js";

function applyOpenAiSelection(entry: SessionEntry) {
  return applyModelOverrideToSessionEntry({
    entry,
    selection: {
      provider: "openai",
      model: "gpt-5.2",
    },
  });
}

function expectRuntimeModelFieldsCleared(entry: SessionEntry, before: number) {
  expect(entry.providerOverride).toBe("openai");
  expect(entry.modelOverride).toBe("gpt-5.2");
  expect(entry.modelProvider).toBeUndefined();
  expect(entry.model).toBeUndefined();
  expect((entry.updatedAt ?? 0) > before).toBe(true);
}

describe("the accounts fast mode was turned on for, when a person picks another model", () => {
  const onAccount = (account: string): SessionEntry => ({
    sessionId: "sess-fast",
    updatedAt: 1,
    providerOverride: "anthropic",
    modelOverride: "claude-opus-5-5",
    authProfileOverride: account,
    fastMode: true,
    fastModeCostShown: true,
    fastModeFor: { accounts: ["anthropic:plan"], at: 1 },
  });

  it("are settled anew where fast mode counted, and stay where it didn't", () => {
    const counted = onAccount("anthropic:plan");
    applyOpenAiSelection(counted);
    expect(counted.fastModeFor).toBeUndefined();
    const leftOut = onAccount("anthropic:key");
    applyOpenAiSelection(leftOut);
    expect(leftOut.fastModeFor?.accounts).toEqual(["anthropic:plan"]);
    const leftOutHere = onAccount("anthropic:key");
    leftOutHere.fastModeFor = { accounts: ["anthropic:plan", "anthropic:key"], at: 1 };
    applyOpenAiSelection(leftOutHere);
    expect(leftOutHere.fastModeFor?.accounts).toEqual(["anthropic:plan", "anthropic:key"]);
  });

  it("stay when Arc or an agent chose the model", () => {
    const entry = onAccount("anthropic:plan");
    applyModelOverrideToSessionEntry({
      entry,
      selection: { provider: "openai", model: "gpt-5.2" },
      initiatedBy: "agent",
    });
    expect(entry.fastModeFor?.accounts).toEqual(["anthropic:plan"]);
  });
});

describe("applyModelOverrideToSessionEntry", () => {
  it("clears stale runtime model fields when switching overrides", () => {
    const before = Date.now() - 5_000;
    const entry: SessionEntry = {
      sessionId: "sess-1",
      updatedAt: before,
      modelProvider: "anthropic",
      model: "claude-sonnet-4-6",
      providerOverride: "anthropic",
      modelOverride: "claude-sonnet-4-6",
      contextTokens: 160_000,
      fallbackNoticeSelectedModel: "anthropic/claude-sonnet-4-6",
      fallbackNoticeActiveModel: "anthropic/claude-sonnet-4-6",
      fallbackNoticeReason: "provider temporary failure",
    };

    const result = applyOpenAiSelection(entry);

    expect(result.updated).toBe(true);
    expectRuntimeModelFieldsCleared(entry, before);
    expect(entry.contextTokens).toBeUndefined();
    expect(entry.fallbackNoticeSelectedModel).toBeUndefined();
    expect(entry.fallbackNoticeActiveModel).toBeUndefined();
    expect(entry.fallbackNoticeReason).toBeUndefined();
  });

  it("clears stale runtime model fields even when override selection is unchanged", () => {
    const before = Date.now() - 5_000;
    const entry: SessionEntry = {
      sessionId: "sess-2",
      updatedAt: before,
      modelProvider: "anthropic",
      model: "claude-sonnet-4-6",
      providerOverride: "openai",
      modelOverride: "gpt-5.2",
      contextTokens: 160_000,
    };

    const result = applyOpenAiSelection(entry);

    expect(result.updated).toBe(true);
    expectRuntimeModelFieldsCleared(entry, before);
    expect(entry.contextTokens).toBeUndefined();
  });

  it("retains aligned runtime model fields when selection and runtime already match", () => {
    const before = Date.now() - 5_000;
    const entry: SessionEntry = {
      sessionId: "sess-3",
      updatedAt: before,
      modelProvider: "openai",
      model: "gpt-5.2",
      providerOverride: "openai",
      modelOverride: "gpt-5.2",
      contextTokens: 200_000,
    };

    const result = applyModelOverrideToSessionEntry({
      entry,
      selection: {
        provider: "openai",
        model: "gpt-5.2",
      },
    });

    expect(result.updated).toBe(false);
    expect(entry.modelProvider).toBe("openai");
    expect(entry.model).toBe("gpt-5.2");
    expect(entry.contextTokens).toBe(200_000);
    expect(entry.updatedAt).toBe(before);
  });

  it("clears stale contextTokens when switching back to the default model", () => {
    const before = Date.now() - 5_000;
    const entry: SessionEntry = {
      sessionId: "sess-4",
      updatedAt: before,
      providerOverride: "local",
      modelOverride: "sunapi386/llama-3-lexi-uncensored:8b",
      contextTokens: 4_096,
    };

    const result = applyModelOverrideToSessionEntry({
      entry,
      selection: {
        provider: "local",
        model: "llama3.1:8b",
        isDefault: true,
      },
    });

    expect(result.updated).toBe(true);
    expect(entry.providerOverride).toBeUndefined();
    expect(entry.modelOverride).toBeUndefined();
    expect(entry.contextTokens).toBeUndefined();
    expect((entry.updatedAt ?? 0) > before).toBe(true);
  });
});

describe("model switch attribution (#331)", () => {
  // The agent can switch its own model and is deliberately not stopped from
  // doing so, so the actor rides along with the selection that caused it.
  const freshEntry = (): SessionEntry => ({ sessionId: "sess-attr", updatedAt: Date.now() - 5_000 });

  it("stamps the agent when the agent chose the model", () => {
    const entry = freshEntry();
    applyModelOverrideToSessionEntry({
      entry,
      selection: { provider: "openai", model: "gpt-5.2" },
      initiatedBy: "agent",
    });
    expect(entry.modelInitiatedBy).toBe("agent");
  });

  it("leaves an operator switch unattributed", () => {
    const entry = freshEntry();
    applyModelOverrideToSessionEntry({
      entry,
      selection: { provider: "openai", model: "gpt-5.2" },
    });
    expect(entry.modelInitiatedBy).toBeUndefined();
  });

  it("clears the agent stamp when the operator takes the session back", () => {
    // Without this the operator's own picker change would inherit the agent's
    // attribution and the divider would keep naming the agent forever.
    const entry = freshEntry();
    applyModelOverrideToSessionEntry({
      entry,
      selection: { provider: "openai", model: "gpt-5.2" },
      initiatedBy: "agent",
    });
    expect(entry.modelInitiatedBy).toBe("agent");

    const before = Date.now() - 1_000;
    entry.updatedAt = before;
    const result = applyModelOverrideToSessionEntry({
      entry,
      selection: { provider: "anthropic", model: "claude-opus-5" },
    });
    expect(entry.modelInitiatedBy).toBeUndefined();
    expect(result.updated).toBe(true);
  });

  it("clears the agent stamp on an automatic fallback promotion", () => {
    // promoteSessionFallbackModel applies a selection with no actor; an
    // automatic promotion is nobody's deliberate choice.
    const entry = freshEntry();
    applyModelOverrideToSessionEntry({
      entry,
      selection: { provider: "openai", model: "gpt-5.2" },
      initiatedBy: "agent",
    });
    applyModelOverrideToSessionEntry({
      entry,
      selection: { provider: "openai", model: "gpt-5.2-mini" },
      profileOverrideSource: "auto",
    });
    expect(entry.modelInitiatedBy).toBeUndefined();
  });

  it("drops a promoted fallback's record, and a move to a plan's, with any new pick", () => {
    const entry = {
      sessionId: "s",
      updatedAt: 1,
      providerOverride: "openai",
      modelOverride: "gpt-fallback",
      modelPromotedFrom: "anthropic/claude-dead",
      modelOnPlan: { from: "openai/gpt-6" },
      modelAccountByArc: true,
    } as SessionEntry;
    const { updated } = applyModelOverrideToSessionEntry({
      entry,
      selection: { provider: "anthropic", model: "claude-new" },
    });
    expect(updated).toBe(true);
    expect(entry.modelPromotedFrom).toBeUndefined();
    expect(entry.modelOnPlan).toBeUndefined();
    expect(entry.modelAccountByArc).toBeUndefined();
  });

  it("stores the rule beside a rule's pin, and drops it with any new pick", () => {
    const modelRule = { ruleId: "coding", when: [{ provider: "scope", value: "coding" }] };
    const selection = { provider: "anthropic", model: "claude-new" };
    const entry = freshEntry();
    applyModelOverrideToSessionEntry({ entry, selection, initiatedBy: "rule", modelRule });
    expect(entry).toMatchObject({ modelInitiatedBy: "rule", modelRule });
    // The person picks the very model the rule gave: it is their pick now.
    expect(applyModelOverrideToSessionEntry({ entry, selection }).updated).toBe(true);
    expect(entry.modelInitiatedBy).toBeUndefined();
    expect(entry.modelRule).toBeUndefined();
    applyModelOverrideToSessionEntry({ entry, selection, initiatedBy: "agent", modelRule });
    expect(entry.modelRule).toBeUndefined();
  });

  it("keeps what Auto decided beside Auto's own pin, and drops it with anyone else's", () => {
    const entry: SessionEntry = {
      ...freshEntry(),
      autoModelChoice: { via: "classified", model: "openai/gpt-5.2", route: "coding" },
    };
    applyModelOverrideToSessionEntry({
      entry,
      selection: { provider: "openai", model: "gpt-5.2" },
      initiatedBy: "auto",
    });
    expect(entry.autoModelChoice).toEqual({ via: "classified", model: "openai/gpt-5.2", route: "coding" });

    const result = applyModelOverrideToSessionEntry({
      entry,
      selection: { provider: "anthropic", model: "claude-opus-5" },
    });
    expect(entry.autoModelChoice).toBeUndefined();
    expect(result.updated).toBe(true);
  });

  it("reports the stamp alone as a change, so it is never silently dropped", () => {
    const entry = freshEntry();
    applyModelOverrideToSessionEntry({
      entry,
      selection: { provider: "openai", model: "gpt-5.2" },
    });
    const result = applyModelOverrideToSessionEntry({
      entry,
      selection: { provider: "openai", model: "gpt-5.2" },
      initiatedBy: "agent",
    });
    expect(result.updated).toBe(true);
    expect(entry.modelInitiatedBy).toBe("agent");
  });
});

describe("dropThinkingLevelDisplacedByPromotion", () => {
  // tenant-1a2b3c4e 0.3.238, shakedown item 12: the level was typed into the same
  // sessions.patch that set the pin (so it reads back with source "session"),
  // the pinned provider was not connected, and after the promotion wrote the
  // substitute into the selection the level stayed put -- every later turn ran
  // the substitute at a level chosen for the model the chat had left.
  it("drops a level the chat was carrying for the model it is leaving", () => {
    const entry = { sessionId: "s", updatedAt: 1, thinkingLevel: "low" } as SessionEntry;
    expect(dropThinkingLevelDisplacedByPromotion(entry, undefined)).toBe(true);
    expect(entry.thinkingLevel).toBeUndefined();
  });

  it("keeps a level the operator typed on this turn", () => {
    const entry = { sessionId: "s", updatedAt: 1, thinkingLevel: "low" } as SessionEntry;
    expect(dropThinkingLevelDisplacedByPromotion(entry, "low")).toBe(false);
    expect(entry.thinkingLevel).toBe("low");
  });

  it("drops a stored level even when the turn typed a different one", () => {
    // The turn's own level is what the walk already dispatched; the stored one
    // still belongs to the model being left, so it does not become the pin.
    const entry = { sessionId: "s", updatedAt: 1, thinkingLevel: "low" } as SessionEntry;
    expect(dropThinkingLevelDisplacedByPromotion(entry, "high")).toBe(true);
    expect(entry.thinkingLevel).toBeUndefined();
  });

  it("does nothing for a chat that never pinned a level", () => {
    const entry = { sessionId: "s", updatedAt: 1 } as SessionEntry;
    expect(dropThinkingLevelDisplacedByPromotion(entry, undefined)).toBe(false);
    expect(entry.thinkingLevel).toBeUndefined();
  });
});

describe("applyModelRefOverrideToSessionEntry", () => {
  it("splits on the first slash and stamps initiatedBy like applyModelOverrideToSessionEntry", () => {
    const entry = { sessionId: "s", updatedAt: 1 } as SessionEntry;
    expect(
      applyModelRefOverrideToSessionEntry({
        entry,
        ref: "antigravity/gemini-4-neon",
        initiatedBy: "agent",
      }),
    ).toEqual({ updated: true });
    expect(entry).toMatchObject({
      providerOverride: "antigravity",
      modelOverride: "gemini-4-neon",
      modelInitiatedBy: "agent",
    });

    const nested = { sessionId: "s", updatedAt: 1 } as SessionEntry;
    expect(
      applyModelRefOverrideToSessionEntry({
        entry: nested,
        ref: "openrouter/anthropic/claude-sonnet-4",
      }),
    ).toEqual({ updated: true });
    expect(nested).toMatchObject({
      providerOverride: "openrouter",
      modelOverride: "anthropic/claude-sonnet-4",
    });
    expect(nested.modelInitiatedBy).toBeUndefined();
  });

  it("leaves the entry untouched when the ref lacks a non-empty provider and model", () => {
    for (const ref of ["", "gemini-4-neon", "/gemini-4-neon", "antigravity/", " / "]) {
      const entry = { sessionId: "s", updatedAt: 1 } as SessionEntry;
      expect(applyModelRefOverrideToSessionEntry({ entry, ref }), JSON.stringify(ref)).toEqual({ updated: false });
      expect(entry.providerOverride).toBeUndefined();
      expect(entry.modelOverride).toBeUndefined();
    }
  });
});

describe("a spawned helper's inherited account", () => {
  const pick = (entry: SessionEntry, spawned?: boolean) =>
    applyModelOverrideToSessionEntry({
      entry,
      selection: { provider: "anthropic", model: "claude-sonnet-4-6" },
      profileOverride: "anthropic:d1",
      ...(spawned ? { profileOverrideSpawned: true } : {}),
    });

  it("is a user pin with the spawn's label beside it", () => {
    const entry: SessionEntry = { sessionId: "s", updatedAt: 1 };
    pick(entry, true);
    expect(entry).toMatchObject({
      authProfileOverride: "anthropic:d1",
      authProfileOverrideSource: "user",
      authProfileOverrideSpawned: true,
    });
    expect(isSpawnedAccountPin(entry)).toBe(true);
  });

  it("loses the label on any other pick, and when the account is cleared", () => {
    const repicked: SessionEntry = { sessionId: "s", updatedAt: 1 };
    pick(repicked, true);
    expect(pick(repicked).updated).toBe(true);
    expect(repicked.authProfileOverrideSpawned).toBeUndefined();
    expect(repicked.authProfileOverrideSource).toBe("user");

    const cleared: SessionEntry = { sessionId: "s", updatedAt: 1 };
    pick(cleared, true);
    applyModelOverrideToSessionEntry({
      entry: cleared,
      selection: { provider: "anthropic", model: "claude-sonnet-4-6" },
    });
    expect(cleared.authProfileOverride).toBeUndefined();
    expect(cleared.authProfileOverrideSpawned).toBeUndefined();
  });

  it("never labels a placer's account, and a stale label beside one is inert", () => {
    const placed: SessionEntry = { sessionId: "s", updatedAt: 1 };
    applyModelOverrideToSessionEntry({
      entry: placed,
      selection: { provider: "anthropic", model: "claude-sonnet-4-6" },
      profileOverride: "anthropic:d1",
      profileOverrideSource: "auto",
      profileOverrideSpawned: true,
    });
    expect(placed.authProfileOverrideSpawned).toBeUndefined();
    // The placer writes `auto` over a row without going through this writer; the old label then counts for nothing.
    expect(
      isSpawnedAccountPin({
        authProfileOverride: "anthropic:d2",
        authProfileOverrideSource: "auto",
        authProfileOverrideSpawned: true,
      }),
    ).toBe(false);
    // A row from before the source was recorded is never read as a spawn's.
    expect(isSpawnedAccountPin({ authProfileOverride: "anthropic:d2", authProfileOverrideSpawned: true })).toBe(false);
  });
});
