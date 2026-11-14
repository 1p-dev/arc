import { describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { chatAccountReasonFromStore, chatRowJudge } from "./chat-row-routability.js";

// The judge every chooser in chat's family asks: the canon's levels in the
// canon's order, the account read by its own place when a row names it, and
// nothing kept out when there is no store to read.

const store: AuthProfileStore = {
  version: 1,
  profiles: {
    "openai:billed": { type: "api_key", provider: "openai", key: "sk-1" }, // secret-scan-ok
    "openai:work": { type: "api_key", provider: "openai", key: "sk-2" }, // secret-scan-ok
    "xai:key": { type: "api_key", provider: "xai", key: "sk-3" }, // secret-scan-ok
  },
  accountPlace: { "openai:billed": "not_routable", "xai:key": "not_routable" },
};

describe("the chat row judge", () => {
  const judge = chatRowJudge({
    accountReason: chatAccountReasonFromStore(store),
    allowed: new Set(["xai/grok-allowed"]),
    blocked: new Set(["openai/blocked"]),
  });

  it("answers in the canon's order: allowed, then the account, then blocked, then automatic", () => {
    expect(judge({ provider: "xai", model: "grok-allowed" })).toEqual({ routable: true, decidedBy: "allowed" });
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

  it("keeps nothing out with no store to read", () => {
    const open = chatRowJudge({ accountReason: chatAccountReasonFromStore(null) });
    expect(open({ provider: "xai", model: "grok" }).routable).toBe(true);
  });
});
