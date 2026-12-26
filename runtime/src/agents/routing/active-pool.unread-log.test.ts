/** A chat stopped because its pool settings could not be read says in the log what the operator can do. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const warn = vi.hoisted(() => vi.fn());
vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => ({ ...actual.createSubsystemLogger(name), warn }),
  };
});

import { type ActivePoolResolutionDeps, resolveActivePoolForContext } from "./active-pool.js";

const readable: ActivePoolResolutionDeps = {
  readAgentPoolStrict: () => ({ status: "absent" }),
  readProjectPoolPolicyStrict: () => ({ status: "present", defaultPoolId: "studio", allowedPools: ["studio"] }),
  isPoolFenceSeen: () => true,
};
const unreadableProject: ActivePoolResolutionDeps = {
  ...readable,
  readProjectPoolPolicyStrict: () => ({ status: "unavailable", error: "bad list" }),
};
const inherited = { sessionPoolId: "client-b", sessionPoolAssignedBy: "inherited" as const, projectId: "p" };

describe("the log line of a chat stopped on unread pool settings", () => {
  beforeEach(() => warn.mockReset());

  it("names a new chat, then a restart, when the chat that started it can't be read", () => {
    const pool = resolveActivePoolForContext({ ...inherited, sessionPoolProofUnreadable: true }, readable);
    expect(pool.storeUnavailableFenced).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /^evt=active-pool-inherited-proof-unread .* fix=start a new chat; if every chat is affected, restart Arc$/,
      ),
    );
  });

  it.each([
    ["a chat on an inherited pool", inherited, "active-pool-inherited-proof-unread"],
    ["any other chat", { projectId: "p" }, "active-pool-project-unread"],
  ])("names a restart, then the project's pools, when the project can't be read, for %s", (_who, chat, evt) => {
    const pool = resolveActivePoolForContext(chat, unreadableProject);
    expect(pool.storeUnavailableFenced).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`^evt=${evt} .* fix=restart Arc; .*Account pools card$`)),
    );
  });
});
