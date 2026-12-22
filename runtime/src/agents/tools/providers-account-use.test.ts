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

  /** The card, answered by `askOperator`, and the notes the chat gets once it is answered (T-1207: nothing waits). */
  function card(askOperator: (ask: { line: string; turn: unknown }) => Promise<boolean | null>) {
    const notes: string[] = [];
    return {
      notes,
      deps: {
        askOperator,
        deliverNote: async (params: { input: { text: string } }) => void notes.push(params.input.text),
        recordNote: async (params: { text: string }) => void notes.push(params.text),
        askingOrigin: () => ({ origin: "operator" as const, passedOn: false }),
      },
    };
  }

  it("turning it on raises the operator's card with the provider's warning, and writes nothing until yes", async () => {
    const d = deps();
    let answer!: (yes: boolean | null) => void;
    const asks: Array<{ line: string; turn: unknown }> = [];
    const c = card(
      (ask) =>
        new Promise<boolean | null>((resolve) => {
          asks.push(ask);
          answer = resolve;
        }),
    );
    const pending = await executeAccountUse(ON, CTX, { ...d, card: c.deps } as never);
    expect(pending).toMatchObject({ status: "ok", use: "arc", pending: true });
    expect(asks[0]?.line).toBe(
      'Turn on "Use in Arc" for vendor-off (sign-in)? Its terms limit other apps. (Last checked: December 2026)',
    );
    expect(asks[0]?.turn).toEqual({ sessionKey: "agent:main:main", agentId: "main", runId: "run-1" });
    expect(d.write).not.toHaveBeenCalled();
    answer(true);
    await vi.waitFor(() => expect(c.notes).toHaveLength(1));
    expect(d.write).toHaveBeenCalledWith({
      profileId: "vendor-off:plan",
      kind: "arc",
      allowed: true,
      by: "agent:main:main: approved by the operator on the card",
      asAsked: { allowed: false, row: null, warning: "Its terms limit other apps.", checkedAt: "2026-12" },
    });
    expect(recorded.logs).toContain(
      "evt=account-use-set-by-agent agent=main session=agent:main:main origin=operator passedOn=false scheduledJobs=0 profile=vendor-off:plan use=arc allowed=true",
    );
  });

  it("raises the card in the operator's device turn when the call has one", async () => {
    const d = deps();
    const c = card(vi.fn(async () => true));
    const turn = { sessionKey: "agent:main:main", agentId: "main", runId: "run-1" };
    await executeAccountUse(ON, { ...CTX, operatorDeviceTurn: turn }, { ...d, card: c.deps } as never);
    expect(c.deps.askOperator).toHaveBeenCalledWith(expect.objectContaining({ turn }));
    // The yes is carried out after the call returns; its log line must not land in the next test.
    await vi.waitFor(() => expect(c.notes).toHaveLength(1));
  });

  it.each([
    [false, /said no/],
    [null, /did not answer/],
  ] as const)("writes nothing when the card answers %s, and tells the chat", async (yes, message) => {
    const d = deps();
    const c = card(async () => yes);
    const answer = await executeAccountUse(ON, CTX, { ...d, card: c.deps } as never);
    expect(answer).toMatchObject({ status: "ok", pending: true });
    await vi.waitFor(() => expect(c.notes).toHaveLength(1));
    expect(c.notes[0]).toMatch(message);
    expect(d.write).not.toHaveBeenCalled();
    expect(recorded.logs).toEqual([]);
  });

  it("writes nothing while a card from the same chat is already waiting", async () => {
    const d = deps();
    let release!: (yes: boolean) => void;
    const first = card(() => new Promise<boolean>((resolve) => (release = resolve)));
    await executeAccountUse(ON, CTX, { ...d, card: first.deps } as never);
    const second = await executeAccountUse(ON, CTX, { ...d, card: card(async () => true).deps } as never);
    expect(second).toMatchObject({ status: "error", error: "operator_busy" });
    release(false);
    await vi.waitFor(() => expect(first.notes).toHaveLength(1));
    expect(d.write).not.toHaveBeenCalled();
  });

  it("the agent's own confirm token never turns it on", async () => {
    const d = deps();
    const c = card(vi.fn(async () => false));
    const answer = await executeAccountUse({ ...ON, confirm: "confirm-made-up", reason: "I confirm it myself." }, CTX, {
      ...d,
      card: c.deps,
    } as never);
    expect(c.deps.askOperator).toHaveBeenCalledTimes(1);
    expect(answer).toMatchObject({ status: "ok", pending: true });
    await vi.waitFor(() => expect(c.notes).toHaveLength(1));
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
    const c = card(async () => false);
    await executeAccountUse({ ...ON, confirm: token, reason: "I confirm it myself." }, CTX, {
      ...d,
      card: c.deps,
    } as never);
    await vi.waitFor(() => expect(c.notes).toHaveLength(1));
    expect(c.notes[0]).toMatch(/said no/);
    expect(d.write).not.toHaveBeenCalled();
  });

  it("refuses without asking when the call has no chat to ask in", async () => {
    const d = deps();
    const c = card(vi.fn(async () => true));
    const answer = await executeAccountUse(ON, { ...CTX, sessionKey: "" }, { ...d, card: c.deps } as never);
    expect(answer).toMatchObject({ status: "error", error: "operator_unavailable" });
    expect(c.deps.askOperator).not.toHaveBeenCalled();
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
