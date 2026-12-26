import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessListedAccount } from "./list.js";

// Which account a person may name for a harness chat: one the chat's own pool may use for the model's provider.

const world = vi.hoisted(() => ({ list: [] as unknown[], unreadable: false, asked: [] as unknown[] }));
vi.mock("../../agents/agent-harness/execution-kind.js", () => ({
  readHarnessAgentState: (agentId: string) => (agentId === "scout" ? "ordinary" : "harness"),
}));
vi.mock("../../agents/agent-paths.js", () => ({ resolvePlayerOneCodingAgentDir: () => "/test/agent" }));
vi.mock("../../agents/auth-profiles.js", () => ({ ensureAuthProfileStore: () => ({ version: 1, profiles: {} }) }));
vi.mock("./effective-pool.js", () => ({
  resolveHarnessScopeForSession: (params: { agentId: string }) => ({ agentId: params.agentId }),
  readEffectiveHarnessListedAccounts: (params: unknown) => {
    world.asked.push(params);
    if (world.unreadable) {
      throw new Error("routing store fault");
    }
    return world.list;
  },
}));

const { namedAccountRefusal } = await import("./named-account-check.js");

const listed = (profileId: string, over: Partial<HarnessListedAccount> = {}): HarnessListedAccount => ({
  profileId,
  provider: "anthropic",
  phrase: "in_your_plan",
  canBill: false,
  family: true,
  ...over,
});
const ask = (account: string, ref = "anthropic/claude-opus-5-5", agentId = "coder") =>
  namedAccountRefusal({ cfg: {}, sessionKey: `agent:${agentId}:acp:s1`, agentId, harness: "claude", ref, account });

describe("an account named for a harness chat", () => {
  beforeEach(() => {
    world.list = [listed("anthropic:work"), listed("anthropic:key", { canBill: true, needsOk: true })];
    world.unreadable = false;
    world.asked = [];
  });

  it("is taken when the chat's pool may use it for the model", () => {
    expect(ask("anthropic:work")).toBeUndefined();
  });

  it.each([
    ["is not in the pool", "anthropic:other", "anthropic/claude-opus-5-5"],
    ["bills and has no yes", "anthropic:key", "anthropic/claude-opus-5-5"],
    ["is another provider's", "anthropic:work", "openai/gpt-6"],
  ])("is refused when it %s", (_label, account, ref) => {
    expect(ask(account, ref)).toContain("Nothing was changed");
  });

  it("is refused while the pool cannot be read", () => {
    world.unreadable = true;
    expect(ask("anthropic:work")).toContain("cannot be read now");
  });

  it("reads the pool Arc's own chats use for an ordinary agent", () => {
    ask("anthropic:work", undefined, "scout");
    ask("anthropic:work");
    expect(world.asked[0]).toMatchObject({ poolHarness: "arc" });
    expect(world.asked[1]).not.toHaveProperty("poolHarness");
  });
});
