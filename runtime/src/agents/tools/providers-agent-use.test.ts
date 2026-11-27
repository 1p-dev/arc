import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";

// providers action=agent_use (A-1127-11): an agent sets an account's "Let my agents use it" switch only through the
// harness:agent-use confirm step, and the step's why is recorded with who set it.

const recorded = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>>, logs: [] as string[] }));
vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({
    info: (line: string) => recorded.logs.push(line),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}));
vi.mock("../confirm/record.js", () => ({
  recordConfirmedCall: async (call: Record<string, unknown>) => {
    recorded.calls.push(call);
  },
}));

const { clearConfirmTokensForTest } = await import("../confirm/tokens.js");
const { executeAgentUse } = await import("./providers-agent-use.js");

const STORE: AuthProfileStore = {
  version: 1,
  profiles: {
    "google-antigravity:node-1": {
      type: "machine",
      provider: "google-antigravity",
      nodeId: "node-1",
      status: "signed-in",
      statusAt: 1,
    },
    "anthropic:key": { type: "api_key", provider: "anthropic" },
  },
};
const CTX = { sessionKey: "agent:main:main", runId: "run-1", agentId: "main" };

function deps() {
  const write = vi.fn(async (params: { profileId: string; allowed: boolean; by: string }) => ({
    ok: true as const,
    setting: { allowed: params.allowed, by: params.by, at: "2026-11-27T10:00:00.000Z" },
  }));
  return { read: () => STORE, write, turnOrigin: () => ({ origin: "operator" as const, passedOn: false }) };
}

describe("providers agent_use", () => {
  beforeEach(() => {
    clearConfirmTokensForTest();
    recorded.calls = [];
    recorded.logs = [];
  });

  it("asks to confirm first, and writes nothing", async () => {
    const d = deps();
    const answer = await executeAgentUse(
      { action: "agent_use", profileId: "google-antigravity:node-1", allowed: true },
      CTX,
      d as never,
    );
    expect(answer).toMatchObject({ status: "error", error: "confirm_required" });
    expect(String((answer as unknown as { message: string }).message)).toMatch(/confirm: "confirm-[^"]+"/);
    expect(d.write).not.toHaveBeenCalled();
  });

  it("sets it with the token and a reason, recording the confirming session and its why", async () => {
    const d = deps();
    const call = { action: "agent_use", profileId: "google-antigravity:node-1", allowed: true };
    const first = (await executeAgentUse(call, CTX, d as never)) as unknown as { message: string };
    const token = /confirm: "([^"]+)"/.exec(first.message)?.[1];
    expect(token).toBeDefined();
    const second = await executeAgentUse(
      { ...call, confirm: token, reason: "The operator asked me to let the tests run on it." },
      CTX,
      d as never,
    );
    expect(second).toMatchObject({ status: "ok", profileId: "google-antigravity:node-1" });
    expect(d.write).toHaveBeenCalledWith({
      profileId: "google-antigravity:node-1",
      allowed: true,
      by: "agent:main:main: The operator asked me to let the tests run on it.",
    });
    expect(recorded.calls).toEqual([
      expect.objectContaining({
        kind: "harness:agent-use",
        tool: "providers",
        reason: "The operator asked me to let the tests run on it.",
        sessionKey: "agent:main:main",
      }),
    ]);
    // And a log line with who, in which chat, from which turn, and the value.
    expect(recorded.logs).toContain(
      "evt=agent-use-set-by-agent agent=main session=agent:main:main origin=operator passedOn=false scheduledJobs=0 profile=google-antigravity:node-1 allowed=true",
    );
  });

  it("leaves no Confirmed notice and no log line when the store write fails", async () => {
    const d = {
      ...deps(),
      write: vi.fn(async () => ({ ok: false as const, error: "unwritten" as const })),
    };
    const call = { action: "agent_use", profileId: "google-antigravity:node-1", allowed: true };
    const first = (await executeAgentUse(call, CTX, d as never)) as unknown as { message: string };
    const token = /confirm: "([^"]+)"/.exec(first.message)?.[1];
    expect(await executeAgentUse({ ...call, confirm: token, reason: "Asked to." }, CTX, d as never)).toMatchObject({
      status: "error",
      error: "unwritten",
    });
    expect(recorded.calls).toEqual([]);
    expect(recorded.logs).toEqual([]);
  });

  it("asks for a reason when the token comes without one, and keeps the token", async () => {
    const d = deps();
    const call = { action: "agent_use", profileId: "google-antigravity:node-1", allowed: true };
    const first = (await executeAgentUse(call, CTX, d as never)) as unknown as { message: string };
    const token = /confirm: "([^"]+)"/.exec(first.message)?.[1];
    expect(await executeAgentUse({ ...call, confirm: token }, CTX, d as never)).toMatchObject({
      error: "confirm_reason_required",
    });
    expect(await executeAgentUse({ ...call, confirm: token, reason: "Asked to." }, CTX, d as never)).toMatchObject({
      status: "ok",
    });
  });

  it("never takes a token for one change as another: on is not off", async () => {
    const d = deps();
    const on = { action: "agent_use", profileId: "google-antigravity:node-1", allowed: true };
    const first = (await executeAgentUse(on, CTX, d as never)) as unknown as { message: string };
    const token = /confirm: "([^"]+)"/.exec(first.message)?.[1];
    const answer = await executeAgentUse(
      { ...on, allowed: false, confirm: token, reason: "Asked to." },
      CTX,
      d as never,
    );
    expect(answer).toMatchObject({ error: "confirm_required" });
    expect(d.write).not.toHaveBeenCalled();
  });

  it("refuses a key, which has no switch, and an account that is not there", async () => {
    const d = deps();
    expect(await executeAgentUse({ profileId: "anthropic:key", allowed: false }, CTX, d as never)).toMatchObject({
      error: "no_switch",
    });
    expect(await executeAgentUse({ profileId: "nobody:x", allowed: true }, CTX, d as never)).toMatchObject({
      error: "unknown_account",
    });
    expect(await executeAgentUse({ profileId: "google-antigravity:node-1" }, CTX, d as never)).toMatchObject({
      error: "invalid_params",
    });
  });
});
