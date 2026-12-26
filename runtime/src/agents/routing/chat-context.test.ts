import { describe, expect, it } from "vitest";
import { chatRoutingContext, sessionRowAccountInput } from "./chat-context.js";

// A chat's routing context carries who assigned its pool, so the route names the tier the pool came from
// (`ResolvedRoute.poolSource`). The project is passed in each case: it stands in for the stored lookup.
const SESSION_KEY = "agent:main:aa:pool-chat";

describe("chatRoutingContext pool fields", () => {
  it("carries the pool and who assigned it", () => {
    const context = chatRoutingContext({
      sessionKey: SESSION_KEY,
      entry: { poolId: " g1 ", poolAssignedBy: "operator" },
      projectId: "proj-1",
    });
    expect(context).toMatchObject({ poolId: "g1", sessionPoolAssignedBy: "operator", projectId: "proj-1" });
  });

  it.each(["operator", "agent", "inherited"] as const)("passes %s through unchanged", (assignedBy) => {
    const context = chatRoutingContext({
      sessionKey: SESSION_KEY,
      entry: { poolId: "g1", poolAssignedBy: assignedBy },
      projectId: "proj-1",
    });
    expect(context.sessionPoolAssignedBy).toBe(assignedBy);
  });

  it("names no assigner for a pool the row does not say who set", () => {
    const context = chatRoutingContext({ sessionKey: SESSION_KEY, entry: { poolId: "g1" }, projectId: "proj-1" });
    expect(context.poolId).toBe("g1");
    expect(context).not.toHaveProperty("sessionPoolAssignedBy");
  });

  it("names no assigner for a chat with no pool, even when the row keeps a stale one", () => {
    const context = chatRoutingContext({
      sessionKey: SESSION_KEY,
      entry: { poolAssignedBy: "operator" },
      projectId: "proj-1",
    });
    expect(context).not.toHaveProperty("poolId");
    expect(context).not.toHaveProperty("sessionPoolAssignedBy");
  });
});

describe("the account a chat is on", () => {
  it("is the one its row holds, picked or placed", () => {
    const entry = { authProfileOverride: " anthropic:one " };
    expect(chatRoutingContext({ sessionKey: SESSION_KEY, entry, projectId: "proj-1" }).chatAccount).toBe(
      "anthropic:one",
    );
  });

  it("is absent for a chat with none", () => {
    expect(chatRoutingContext({ sessionKey: SESSION_KEY, entry: {}, projectId: "proj-1" })).not.toHaveProperty(
      "chatAccount",
    );
    expect(sessionRowAccountInput(undefined)).toEqual({});
    expect(sessionRowAccountInput({ authProfileOverride: " " })).toEqual({});
  });
});
