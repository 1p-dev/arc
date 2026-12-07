import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";

// providers action=agent_use (A-1127-11): an agent turns an account's "Let my agents use it" switch on only with the
// operator's yes on an approval card (Mai, 7 Dec 2026), never with its own confirm token; it turns it off through the
// harness:agent-use confirm step, whose why is recorded with who set it.

const recorded = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>>, logs: [] as string[] }));
vi.mock("../../logging/subsystem.js", () => {
  // The card's import chain reaches modules that take a child logger at load.
  const logger = {
    info: (line: string) => recorded.logs.push(line),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
    child: () => logger,
  };
  return { createSubsystemLogger: () => logger };
});
vi.mock("../confirm/record.js", () => ({
  recordConfirmedCall: async (call: Record<string, unknown>) => {
    recorded.calls.push(call);
  },
}));

const { clearConfirmTokensForTest } = await import("../confirm/tokens.js");
const { clearTakeOnCardsForTest } = await import("./policy/take-on-card.js");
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
    clearTakeOnCardsForTest();
    recorded.calls = [];
    recorded.logs = [];
  });

  const ON = { action: "agent_use", profileId: "google-antigravity:node-1", allowed: true };

  it("turning on raises the operator's card and writes nothing until the operator says yes", async () => {
    const d = deps();
    let answer!: (yes: boolean | null) => void;
    const asks: Array<{ line: string; turn: unknown }> = [];
    const askOperator = vi.fn(
      (ask: { line: string; turn: unknown }) =>
        new Promise<boolean | null>((resolve) => {
          asks.push(ask);
          answer = resolve;
        }),
    );
    const pending = executeAgentUse(ON, CTX, d as never, { askOperator });
    await vi.waitFor(() => expect(askOperator).toHaveBeenCalledTimes(1));
    expect(asks[0]?.line).toBe('Turn on "Let my agents use it" for Google Antigravity?');
    expect(asks[0]?.turn).toEqual({ sessionKey: "agent:main:main", agentId: "main" });
    expect(d.write).not.toHaveBeenCalled();
    answer(true);
    expect(await pending).toMatchObject({ status: "ok", profileId: "google-antigravity:node-1" });
    expect(d.write).toHaveBeenCalledWith({
      profileId: "google-antigravity:node-1",
      allowed: true,
      by: "agent:main:main: approved by the operator on the card",
    });
    expect(recorded.logs).toContain(
      "evt=agent-use-set-by-agent agent=main session=agent:main:main origin=operator passedOn=false scheduledJobs=0 profile=google-antigravity:node-1 allowed=true",
    );
  });

  it("raises the card in the operator's device turn when the call has one", async () => {
    const d = deps();
    const askOperator = vi.fn(async () => true);
    const turn = { sessionKey: "agent:main:main", agentId: "main", runId: "run-1" };
    await executeAgentUse(ON, { ...CTX, operatorDeviceTurn: turn }, d as never, { askOperator });
    expect(askOperator).toHaveBeenCalledWith(expect.objectContaining({ turn }));
  });

  it.each([
    [false, "operator_declined", /said no/],
    [null, "operator_no_answer", /did not answer/],
  ] as const)("writes nothing when the card answers %s", async (yes, error, message) => {
    const d = deps();
    const answer = await executeAgentUse(ON, CTX, d as never, { askOperator: async () => yes });
    expect(answer).toMatchObject({ status: "error", error });
    expect(String((answer as unknown as { message: string }).message)).toMatch(message);
    expect(d.write).not.toHaveBeenCalled();
    expect(recorded.logs).toEqual([]);
  });

  it("writes nothing while a card from the same chat is already waiting", async () => {
    const d = deps();
    let release!: (yes: boolean) => void;
    const first = executeAgentUse(ON, CTX, d as never, {
      askOperator: () => new Promise<boolean>((resolve) => (release = resolve)),
    });
    await vi.waitFor(() => expect(release).toBeDefined());
    const second = await executeAgentUse(ON, CTX, d as never, { askOperator: async () => true });
    expect(second).toMatchObject({ status: "error", error: "operator_busy" });
    release(false);
    await first;
    expect(d.write).not.toHaveBeenCalled();
  });

  it("the agent's own confirm token never turns it on", async () => {
    const d = deps();
    const askOperator = vi.fn(async () => false);
    const answer = await executeAgentUse(
      { ...ON, confirm: "confirm-made-up", reason: "I confirm it myself." },
      CTX,
      d as never,
      { askOperator },
    );
    expect(askOperator).toHaveBeenCalledTimes(1);
    expect(answer).toMatchObject({ status: "error", error: "operator_declined" });
    expect(d.write).not.toHaveBeenCalled();
  });

  it("a no on the card writes nothing, even with a token the old confirm step issued for turning on", async () => {
    const d = deps();
    const { issueConfirmToken } = await import("../confirm/tokens.js");
    const { callTextOf } = await import("../confirm/call.js");
    const { token } = issueConfirmToken(
      {
        kind: "harness:agent-use",
        sessionKey: "agent:main:main",
        runId: "run-1",
        parts: { tool: "providers", call: callTextOf(ON) },
        fingerprint: JSON.stringify(["google-antigravity:node-1", true]),
      },
      Date.now(),
    );
    const answer = await executeAgentUse({ ...ON, confirm: token, reason: "I confirm it myself." }, CTX, d as never, {
      askOperator: async () => false,
    });
    expect(answer).toMatchObject({ status: "error", error: "operator_declined" });
    expect(d.write).not.toHaveBeenCalled();
  });

  it("turning off raises no card: it keeps its confirm step, and the token and a reason set it", async () => {
    const d = deps();
    const askOperator = vi.fn(async () => true);
    const off = { action: "agent_use", profileId: "google-antigravity:node-1", allowed: false };
    const first = (await executeAgentUse(off, CTX, d as never, { askOperator })) as unknown as {
      error: string;
      message: string;
    };
    expect(first.error).toBe("confirm_required");
    const token = /confirm: "([^"]+)"/.exec(first.message)?.[1];
    expect(token).toBeDefined();
    const second = await executeAgentUse({ ...off, confirm: token, reason: "Not for agents." }, CTX, d as never, {
      askOperator,
    });
    expect(second).toMatchObject({ status: "ok" });
    expect(askOperator).not.toHaveBeenCalled();
    expect(d.write).toHaveBeenCalledWith({
      profileId: "google-antigravity:node-1",
      allowed: false,
      by: "agent:main:main: Not for agents.",
    });
    expect(recorded.calls).toEqual([expect.objectContaining({ kind: "harness:agent-use", reason: "Not for agents." })]);
  });

  it("leaves no Confirmed notice and no log line when the store write fails", async () => {
    const d = {
      ...deps(),
      write: vi.fn(async () => ({ ok: false as const, error: "unwritten" as const })),
    };
    const off = { action: "agent_use", profileId: "google-antigravity:node-1", allowed: false };
    const first = (await executeAgentUse(off, CTX, d as never)) as unknown as { message: string };
    const token = /confirm: "([^"]+)"/.exec(first.message)?.[1];
    expect(await executeAgentUse({ ...off, confirm: token, reason: "Asked to." }, CTX, d as never)).toMatchObject({
      status: "error",
      error: "unwritten",
    });
    expect(recorded.calls).toEqual([]);
    expect(recorded.logs).toEqual([]);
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
