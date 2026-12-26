import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";

// A sandboxed caller's agent_use and account_use: what it reads (the tool's answer, the note after the card, the
// confirm's record) names the account by its stand-in, never by its owner; the operator's card keeps the real name.

const recorded = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
vi.mock("../../logging/subsystem.js", () => {
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
    child: () => logger,
  };
  return { createSubsystemLogger: () => logger };
});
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
vi.mock("../confirm/record.js", () => ({
  recordConfirmedCall: async (call: Record<string, unknown>) => {
    recorded.calls.push(call);
  },
}));

const { clearConfirmTokensForTest } = await import("../confirm/tokens.js");
const { clearTakeOnCardsForTest } = await import("./policy/take-on-card.js");
const { executeAgentUse } = await import("./providers-agent-use.js");
const { executeAccountUse } = await import("./providers-account-use.js");
const { sandboxedAccountRef } = await import("./sandboxed-profile-ids.js");

const EMAIL = "jane.doe@example.com";
const ID = `vendor-off:${EMAIL}`;
const STORE: AuthProfileStore = {
  version: 1,
  profiles: {
    [ID]: { type: "oauth", provider: "vendor-off", email: EMAIL, expires: 0 } as never,
  },
};

function deps() {
  const write = vi.fn(async (params: { profileId: string; allowed: boolean; by: string }) => ({
    ok: true as const,
    setting: { allowed: params.allowed, by: params.by, at: "2026-12-01T10:00:00.000Z" },
  }));
  return { read: () => STORE, write, turnOrigin: () => ({ origin: "operator" as const, passedOn: false }) };
}

function card() {
  const asked: string[] = [];
  const kept: Array<{ line: string; agentLine?: string }> = [];
  const notes: Array<{ text: string; data?: Record<string, unknown> }> = [];
  let answer: (yes: boolean) => void = () => {};
  return {
    asked,
    kept,
    notes,
    answer: (yes: boolean) => answer(yes),
    deps: {
      askOperator: (ask: { line: string }) => {
        asked.push(ask.line);
        return new Promise<boolean | null>((resolve) => {
          answer = resolve;
        });
      },
      deliverNote: async (params: { input: { text: string; data?: Record<string, unknown> } }) =>
        void notes.push({ text: params.input.text, ...(params.input.data ? { data: params.input.data } : {}) }),
      recordNote: async () => undefined,
      askingOrigin: () => ({ origin: "operator" as const, passedOn: false }),
      waiting: {
        keep: async (c: { line: string; agentLine?: string }) => void kept.push(c),
        markAnswered: async () => undefined,
        forget: async () => undefined,
      },
    },
  };
}

const SANDBOXED = { sessionKey: "agent:main:main", runId: "run-1", agentId: "main", sandboxed: true };
const PLAIN = { sessionKey: "agent:main:main", runId: "run-1", agentId: "main" };

describe("a sandboxed caller's account switches", () => {
  beforeEach(() => {
    clearConfirmTokensForTest();
    clearTakeOnCardsForTest();
    recorded.calls = [];
  });

  const standIn = () => sandboxedAccountRef(ID);

  it("the stand-in is not the id, and names nobody", () => {
    expect(standIn()).not.toBe(ID);
    expect(standIn()).not.toContain("jane");
  });

  it.each([
    [
      "agent_use",
      (c: ReturnType<typeof card>) =>
        executeAgentUse({ profileId: ID, allowed: true }, SANDBOXED, deps() as never, c.deps as never),
    ],
    [
      "account_use",
      (c: ReturnType<typeof card>) =>
        executeAccountUse({ profileId: ID, allowed: true }, SANDBOXED, { ...deps(), card: c.deps } as never),
    ],
  ] as const)("%s on: the answer and the note name the stand-in; the card keeps the real name", async (_, run) => {
    const c = card();
    const answer = (await run(c)) as { status: string; message?: string };
    expect(answer.status).toBe("ok");
    expect(answer.message).toContain(standIn());
    expect(answer.message).not.toContain("jane");
    // The operator's card, and the line kept for it, show the real account.
    expect(c.asked[0]).toContain(EMAIL);
    expect(c.kept[0]?.line).toContain(EMAIL);
    // The line a restart note would quote to the agent names the stand-in.
    expect(c.kept[0]?.agentLine).toContain(standIn());
    expect(c.kept[0]?.agentLine).not.toContain("jane");
    c.answer(false);
    await vi.waitFor(() => expect(c.notes.length).toBe(1));
    expect(c.notes[0]?.text).toContain(standIn());
    expect(c.notes[0]?.text).not.toContain("jane");
    // The note's data keeps the card's real line, which the operator's answered card draws from.
    expect(c.notes[0]?.data?.command).toContain(EMAIL);
  });

  it("unsandboxed, agent_use on reads as before, with no separate agent line", async () => {
    const c = card();
    const answer = (await executeAgentUse(
      { profileId: ID, allowed: true },
      PLAIN,
      deps() as never,
      c.deps as never,
    )) as { message?: string };
    expect(answer.message).toContain(EMAIL);
    expect(c.kept[0]?.agentLine).toBeUndefined();
  });

  it("agent_use off: the confirm step and its record name the stand-in; the switch is written for the real id", async () => {
    const d = deps();
    const off = { action: "agent_use", profileId: ID, allowed: false };
    const first = (await executeAgentUse(off, SANDBOXED, d as never)) as unknown as {
      error: string;
      message: string;
    };
    expect(first.error).toBe("confirm_required");
    expect(first.message).not.toContain("jane");
    const token = /confirm: "([^"]+)"/.exec(first.message)?.[1];
    const second = await executeAgentUse({ ...off, confirm: token, reason: "Not for agents." }, SANDBOXED, d as never);
    expect(second).toMatchObject({ status: "ok" });
    expect(d.write).toHaveBeenCalledWith(expect.objectContaining({ profileId: ID, allowed: false }));
    expect(recorded.calls).toHaveLength(1);
    // Only the operator's own summary names the account: the entry's text and the agent's facts never do.
    const { operatorSummary, ...agentRead } = recorded.calls[0] ?? {};
    expect(JSON.stringify(agentRead)).not.toContain("jane");
    expect(operatorSummary).toContain(ID);
    expect(recorded.calls[0]).toMatchObject({
      summary: expect.stringContaining(standIn()),
      data: { profileId: standIn(), allowed: false },
    });
  });
});
