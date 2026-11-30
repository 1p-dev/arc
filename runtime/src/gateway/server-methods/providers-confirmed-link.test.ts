import { describe, expect, it, vi } from "vitest";
import { confirmedLinkCallerProblem } from "./providers-confirmed-link.js";

// T-ed83194ae649: the gateway re-checks a confirmed link from anyone but the operator, from the session it names.

const session =
  (agentId: string, sandboxed = false) =>
  () => ({ agentId, sandboxed });

describe("confirmedLinkCallerProblem", () => {
  const base = { requestedBy: "main", requestedFrom: "agent:main:main", itemId: "item-1" };

  it("passes the agent's own unsandboxed session that holds use of the item", async () => {
    const holdsUse = vi.fn(async () => true);
    expect(await confirmedLinkCallerProblem(base, { sessionOf: session("main"), holdsUse })).toBeUndefined();
    expect(holdsUse).toHaveBeenCalledWith({ agentId: "main", sessionKey: "agent:main:main" }, "item-1");
  });

  it("refuses with no agent or session named", async () => {
    const deps = { sessionOf: session("main"), holdsUse: async () => true };
    expect(await confirmedLinkCallerProblem({ ...base, requestedBy: undefined }, deps)).toMatch(/requestedBy/);
    expect(await confirmedLinkCallerProblem({ ...base, requestedFrom: " " }, deps)).toMatch(/requestedFrom/);
  });

  it("refuses a requestedFrom that is not the agent's own session key, even one that resolves to it", async () => {
    // Any non-agent key resolves to the default agent, main.
    const deps = { sessionOf: session("main"), holdsUse: async () => true };
    for (const requestedFrom of ["garbage", "main", "agent:worker:main", "agent::main:x", "cron:main"]) {
      expect(await confirmedLinkCallerProblem({ ...base, requestedFrom }, deps), requestedFrom).toMatch(
        /not a session of/,
      );
    }
    expect(await confirmedLinkCallerProblem({ ...base, requestedFrom: "Agent:Main:telegram:1" }, deps)).toBeUndefined();
  });

  it("refuses another agent's session, a sandboxed session and an agent without use", async () => {
    expect(
      await confirmedLinkCallerProblem(base, { sessionOf: session("worker"), holdsUse: async () => true }),
    ).toMatch(/not a session of/);
    expect(
      await confirmedLinkCallerProblem(base, { sessionOf: session("main", true), holdsUse: async () => true }),
    ).toMatch(/sandboxed/);
    expect(await confirmedLinkCallerProblem(base, { sessionOf: session("main"), holdsUse: async () => false })).toMatch(
      /holds no use of the Vault item item-1/,
    );
  });
});
