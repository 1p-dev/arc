import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";

// providers action=account_use (Use in Arc, T-1206): an agent turns a use switch off at once, and on only with the
// operator's yes on an approval card (Mai, 7 Dec 2026), whose line carries the provider's warning and its date; never
// with its own confirm token. Each change logs evt=account-use-set-by-agent.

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
vi.mock("../../catalog/curated-models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../catalog/curated-models.js")>();
  return {
    ...actual,
    curatedProviderAccount: (provider: string) =>
      provider === "vendor-off"
        ? { arcUseDefault: "off", arcUseWarning: "Its terms limit other apps.", termsCheckedAt: "2026-12" }
        : actual.curatedProviderAccount(provider),
  };
});

const { clearConfirmTokensForTest } = await import("../confirm/tokens.js");
const { clearTakeOnCardsForTest } = await import("./policy/take-on-card.js");
const { executeAccountUse } = await import("./providers-account-use.js");

const STORE: AuthProfileStore = {
  version: 1,
  profiles: {
    "vendor-off:plan": { type: "oauth", provider: "vendor-off", expires: 0 },
    "vendor-off:node-1": {
      type: "machine",
      provider: "vendor-off",
      nodeId: "node-1",
      status: "signed-in",
      statusAt: 1,
    },
  },
};
const CTX = { sessionKey: "agent:main:main", runId: "run-1", agentId: "main" };

function deps() {
  const write = vi.fn(async (params: { profileId: string; kind: string; allowed: boolean; by: string }) => ({
    ok: true as const,
    setting: { allowed: params.allowed, by: params.by, at: "2026-12-06T17:00:00.000Z" },
  }));
  return { read: () => STORE, write, turnOrigin: () => ({ origin: "operator" as const, passedOn: false }) };
}

describe("providers account_use", () => {
  beforeEach(() => {
    clearConfirmTokensForTest();
    clearTakeOnCardsForTest();
    recorded.calls = [];
    recorded.logs = [];
  });

  it("turns Use in Arc off at once, with no card, and logs it", async () => {
    const d = deps();
    const answer = await executeAccountUse(
      { action: "account_use", profileId: "vendor-off:plan", allowed: false, reason: "Not to be used." },
      CTX,
      d as never,
    );
    expect(answer).toMatchObject({ status: "ok", use: "arc" });
    expect(d.write).toHaveBeenCalledWith({
      profileId: "vendor-off:plan",
      kind: "arc",
      allowed: false,
      by: "agent:main:main: Not to be used.",
    });
    expect(recorded.calls).toEqual([]);
    expect(recorded.logs).toContain(
      "evt=account-use-set-by-agent agent=main session=agent:main:main origin=operator passedOn=false scheduledJobs=0 profile=vendor-off:plan use=arc allowed=false",
    );
  });

  const ON = { action: "account_use", profileId: "vendor-off:plan", allowed: true };

  it("turning it on raises the operator's card with the provider's warning, and writes nothing until yes", async () => {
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
    const pending = executeAccountUse(ON, CTX, { ...d, askOperator } as never);
    await vi.waitFor(() => expect(askOperator).toHaveBeenCalledTimes(1));
    expect(asks[0]?.line).toBe(
      'Turn on "Use in Arc" for vendor-off (sign-in)? Its terms limit other apps. (Last checked: December 2026)',
    );
    expect(asks[0]?.turn).toEqual({ sessionKey: "agent:main:main", agentId: "main" });
    expect(d.write).not.toHaveBeenCalled();
    answer(true);
    expect(await pending).toMatchObject({ status: "ok", use: "arc" });
    expect(d.write).toHaveBeenCalledWith({
      profileId: "vendor-off:plan",
      kind: "arc",
      allowed: true,
      by: "agent:main:main: approved by the operator on the card",
    });
    expect(recorded.logs).toContain(
      "evt=account-use-set-by-agent agent=main session=agent:main:main origin=operator passedOn=false scheduledJobs=0 profile=vendor-off:plan use=arc allowed=true",
    );
  });

  it("raises the card in the operator's device turn when the call has one", async () => {
    const d = deps();
    const askOperator = vi.fn(async () => true);
    const turn = { sessionKey: "agent:main:main", agentId: "main", runId: "run-1" };
    await executeAccountUse(ON, { ...CTX, operatorDeviceTurn: turn }, { ...d, askOperator } as never);
    expect(askOperator).toHaveBeenCalledWith(expect.objectContaining({ turn }));
  });

  it.each([
    [false, "operator_declined", /said no/],
    [null, "operator_no_answer", /did not answer/],
  ] as const)("writes nothing when the card answers %s", async (yes, error, message) => {
    const d = deps();
    const answer = await executeAccountUse(ON, CTX, { ...d, askOperator: async () => yes } as never);
    expect(answer).toMatchObject({ status: "error", error });
    expect(String((answer as unknown as { message: string }).message)).toMatch(message);
    expect(d.write).not.toHaveBeenCalled();
    expect(recorded.logs).toEqual([]);
  });

  it("writes nothing while a card from the same chat is already waiting", async () => {
    const d = deps();
    let release!: (yes: boolean) => void;
    const first = executeAccountUse(ON, CTX, {
      ...d,
      askOperator: () => new Promise<boolean>((resolve) => (release = resolve)),
    } as never);
    await vi.waitFor(() => expect(release).toBeDefined());
    const second = await executeAccountUse(ON, CTX, { ...d, askOperator: async () => true } as never);
    expect(second).toMatchObject({ status: "error", error: "operator_busy" });
    release(false);
    await first;
    expect(d.write).not.toHaveBeenCalled();
  });

  it("the agent's own confirm token never turns it on", async () => {
    const d = deps();
    const askOperator = vi.fn(async () => false);
    const answer = await executeAccountUse({ ...ON, confirm: "confirm-made-up", reason: "I confirm it myself." }, CTX, {
      ...d,
      askOperator,
    } as never);
    expect(askOperator).toHaveBeenCalledTimes(1);
    expect(answer).toMatchObject({ status: "error", error: "operator_declined" });
    expect(d.write).not.toHaveBeenCalled();
    expect(recorded.calls).toEqual([]);
  });

  it("a no on the card writes nothing, even with a valid token of the old confirm step", async () => {
    const d = deps();
    const { issueConfirmToken } = await import("../confirm/tokens.js");
    const { callTextOf } = await import("../confirm/call.js");
    const { token } = issueConfirmToken(
      {
        kind: "account:use",
        sessionKey: "agent:main:main",
        runId: "run-1",
        parts: { tool: "providers", call: callTextOf(ON) },
        fingerprint: JSON.stringify(["vendor-off:plan", "arc", true]),
      },
      Date.now(),
    );
    const answer = await executeAccountUse({ ...ON, confirm: token, reason: "I confirm it myself." }, CTX, {
      ...d,
      askOperator: async () => false,
    } as never);
    expect(answer).toMatchObject({ status: "error", error: "operator_declined" });
    expect(d.write).not.toHaveBeenCalled();
  });

  it("refuses without asking when the call has no chat to ask in", async () => {
    const d = deps();
    const askOperator = vi.fn(async () => true);
    const answer = await executeAccountUse(ON, { ...CTX, sessionKey: "" }, { ...d, askOperator } as never);
    expect(answer).toMatchObject({ status: "error", error: "operator_unavailable" });
    expect(askOperator).not.toHaveBeenCalled();
    expect(d.write).not.toHaveBeenCalled();
  });

  it("a sign-in held on a computer has no switch", async () => {
    expect(
      await executeAccountUse(
        { action: "account_use", profileId: "vendor-off:node-1", allowed: false },
        CTX,
        deps() as never,
      ),
    ).toMatchObject({ status: "error", error: "no_switch" });
  });
});
