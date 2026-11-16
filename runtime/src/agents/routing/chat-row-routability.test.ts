import { describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { chatAccountFactsFromStore, chatRowJudge } from "./chat-row-routability.js";

// The judge every chooser in chat's family asks: the canon's levels in the
// canon's order, the account read by its own place when a row names it, and
// nothing kept out when there is no store to read.

const store: AuthProfileStore = {
  version: 1,
  profiles: {
    "openai:billed": { type: "api_key", provider: "openai", key: "sk-1" }, // secret-scan-ok
    "openai:work": { type: "api_key", provider: "openai", key: "sk-2" }, // secret-scan-ok
    "xai:key": { type: "api_key", provider: "xai", key: "sk-3" }, // secret-scan-ok
    "openai-codex:plan": { type: "oauth", provider: "openai-codex", access: "a", refresh: "r", expires: 9e15 }, // secret-scan-ok
  },
  accountPlace: { "openai:billed": "not_routable", "xai:key": "not_routable", "openai-codex:plan": "not_routable" },
};

describe("the chat row judge", () => {
  const held: string[] = [];
  const judge = chatRowJudge({
    ...chatAccountFactsFromStore(store),
    allowed: new Set(["xai/grok-allowed", "openai-codex/gpt-allowed"]),
    blocked: new Set(["openai/blocked"]),
    noteNeedsOk: (row) => held.push(`${row.provider}/${row.model}`),
  });

  it("answers in the canon's order: allowed, then the account, then blocked, then automatic", () => {
    // An allowed model on a plan account kept out of chat cannot bill, so its allow lifts the account.
    expect(judge({ provider: "openai-codex", model: "gpt-allowed" })).toEqual({ routable: true, decidedBy: "allowed" });
    expect(judge({ provider: "xai", model: "grok" })).toMatchObject({
      routable: false,
      level: "account",
      drop: "account_not_routable",
    });
    expect(judge({ provider: "openai", model: "blocked" })).toMatchObject({
      routable: false,
      level: "model",
      drop: "model_not_routable",
    });
    expect(judge({ provider: "openai", model: "gpt" })).toEqual({ routable: true, decidedBy: "nothing" });
  });

  it("reads a provider as kept out only when every account is, and a named account by its own place", () => {
    expect(judge({ provider: "openai", model: "gpt" }).routable).toBe(true);
    expect(judge({ provider: "openai", model: "gpt", profileId: "openai:billed" })).toMatchObject({
      routable: false,
      level: "account",
    });
    expect(judge({ provider: "openai", model: "gpt", profileId: "openai:work" }).routable).toBe(true);
  });

  // Frank, 2026-11-16: nothing that can bill is used automatically until the operator said yes for that use.
  it("holds an allowed model whose kept-out key bills for the operator's OK, and notes it", () => {
    expect(judge({ provider: "xai", model: "grok-allowed" })).toMatchObject({
      routable: false,
      level: "account",
      decidedBy: "account",
      needsOk: true,
    });
    expect(held).toContain("xai/grok-allowed");
    // Once the key is allowed for chat, the same allow is used automatically.
    const placed = chatRowJudge({
      ...chatAccountFactsFromStore({ ...store, accountPlace: { ...store.accountPlace, "xai:key": "routable" } }),
      allowed: new Set(["xai/grok-allowed"]),
    });
    expect(placed({ provider: "xai", model: "grok-allowed" })).toEqual({ routable: true, decidedBy: "allowed" });
  });

  it("keeps nothing out with no store to read", () => {
    const open = chatRowJudge(chatAccountFactsFromStore(null));
    expect(open({ provider: "xai", model: "grok" }).routable).toBe(true);
  });
});
