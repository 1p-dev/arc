import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeRoutingStore, setRoutingDbPathForTests } from "../agents/routing/store.js";
import { accountUseRefusalSentence } from "../canon/account-use.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";

// A refused model switch is written into the chat, where its agent reads it: in a sandboxed session the refusal names
// no account, and the operator's sentence is kept beside it.

const NAMED = accountUseRefusalSentence("not_used_in_arc", "Claude (Pat Work)");

vi.mock("../agents/availability/evaluate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/availability/evaluate.js")>()),
  evaluateAvailability: () => ({
    automatic: false,
    pickable: false,
    enabled: false,
    canBill: false,
    billingPhrase: "in_your_plan",
    reason: "not_used_in_arc",
    explanation: NAMED,
    readyProfiles: [],
    accounts: [],
  }),
}));

const { applySessionsPatchToStore } = await import("./sessions-patch.js");

const KEY = "agent:main:main";

async function refusal(cfg: PlayerOneConfig) {
  const store: Record<string, SessionEntry> = { [KEY]: { sessionId: "s-main", updatedAt: 1 } };
  const result = await applySessionsPatchToStore({
    cfg,
    store,
    storeKey: KEY,
    patch: { key: KEY, model: "openai/gpt-6", initiatedBy: "agent" },
    loadGatewayModelCatalog: async () => [{ provider: "openai", id: "gpt-6", name: "gpt" }],
  });
  return result.ok ? (result.modelRefused as { message: string; operatorMessage?: string } | undefined) : undefined;
}

describe("a model switch refused because its account is off", () => {
  beforeEach(() => setRoutingDbPathForTests(":memory:"));
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
  });

  it("names no account in a sandboxed session, and keeps the operator's sentence apart", async () => {
    const refused = await refusal({ agents: { defaults: { sandbox: { mode: "all" } } } } as PlayerOneConfig);
    expect(refused?.message).toBe(accountUseRefusalSentence("not_used_in_arc", undefined, { outside: true }));
    expect(refused?.message).not.toContain("Pat");
    expect(refused?.operatorMessage).toBe(NAMED);
  });

  it("reads as before in any other session", async () => {
    const refused = await refusal({} as PlayerOneConfig);
    expect(refused?.message).toBe(NAMED);
    expect(refused?.operatorMessage).toBeUndefined();
  });
});
