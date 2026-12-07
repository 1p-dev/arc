import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";

// providers account_use turning a switch on without holding the turn (T-1207, Frank 7 Dec 2026 15:26, "Yes, don't
// block"): the agent gets "asked on a card" at once, the switch is written on the operator's yes as the card showed
// it, and the chat is told. Shape: arc-arc `plans/turn-on-cards-dont-block/02-shape.md`.

const recorded = vi.hoisted(() => ({ logs: [] as string[] }));
vi.mock("../../logging/subsystem.js", () => {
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

const { clearTakeOnCardsForTest } = await import("./policy/take-on-card.js");
const { executeAccountUse } = await import("./providers-account-use.js");

const STORE: AuthProfileStore = {
  version: 1,
  profiles: {
    "vendor-off:plan": { type: "oauth", provider: "vendor-off", expires: 0 },
    "vendor-off:team": { type: "oauth", provider: "vendor-off", expires: 0 },
  },
};
const CTX = { sessionKey: "agent:main:main", runId: "run-1", agentId: "main" };
const ON = { action: "account_use", profileId: "vendor-off:plan", allowed: true };

/** The card answered by hand, the notes the chat got, and the writer. */
function rig(written: { ok: true } | { ok: false; error: string; what?: string } = { ok: true }) {
  const answers = new Map<string, (yes: boolean | null) => void>();
  const lines: string[] = [];
  const notes: Array<{ text: string; event: unknown }> = [];
  const write = vi.fn(async (params: { profileId: string; kind: string; allowed: boolean; by: string }) =>
    written.ok
      ? { ok: true as const, setting: { allowed: params.allowed, by: params.by, at: "2026-12-07T15:20:00.000Z" } }
      : written,
  );
  const card = {
    askOperator: (ask: { id: string; line: string }) => {
      lines.push(ask.line);
      return new Promise<boolean | null>((resolve) => answers.set(ask.id, resolve));
    },
    chatIsOutside: () => false,
    deliverNote: async (params: { input: { text: string; data?: Record<string, unknown> } }) => {
      notes.push({ text: params.input.text, event: params.input.data?.event });
    },
    recordNote: async () => undefined,
    waiting: { keep: async () => undefined, markAnswered: async () => undefined, forget: async () => undefined },
  };
  const deps = { read: () => STORE, write, turnOrigin: () => ({ origin: "operator" as const, passedOn: false }), card };
  const answer = async (id: string, yes: boolean | null) => {
    answers.get(id)?.(yes);
    await vi.waitFor(() => expect(notes.length).toBeGreaterThan(0));
  };
  return { deps, write, lines, notes, answer };
}

type Pending = { status: string; pending?: boolean; approvalId?: string; message?: string; alreadyAsked?: boolean };

describe("providers account_use on, without holding the turn", () => {
  beforeEach(() => {
    clearTakeOnCardsForTest();
    recorded.logs = [];
  });

  it("answers at once that it asked on a card, and writes nothing yet", async () => {
    const r = rig();
    const answer = (await executeAccountUse(ON, CTX, r.deps as never)) as Pending;
    expect(answer).toMatchObject({ status: "ok", pending: true, approvalId: expect.any(String) });
    // The pending text says the card ends on a restart (02-shape.md).
    expect(answer.message).toMatch(/card/i);
    expect(answer.message).toMatch(/restart/i);
    expect(r.lines).toEqual([
      'Turn on "Use in Arc" for vendor-off (sign-in)? Its terms limit other apps. (Last checked: December 2026)',
    ]);
    expect(r.write).not.toHaveBeenCalled();
  });

  it("on the operator's yes writes the switch as the card showed it, by the card, and tells the chat", async () => {
    const r = rig();
    const answer = (await executeAccountUse(ON, CTX, r.deps as never)) as Pending;
    await r.answer(answer.approvalId!, true);
    expect(r.write).toHaveBeenCalledTimes(1);
    expect(r.write).toHaveBeenCalledWith({
      profileId: "vendor-off:plan",
      kind: "arc",
      allowed: true,
      by: "agent:main:main: approved by the operator on the card",
      asAsked: { allowed: false, row: null, warning: "Its terms limit other apps.", checkedAt: "2026-12" },
    });
    expect(r.notes).toEqual([{ text: expect.stringMatching(/turned on/i), event: "completed" }]);
    expect(recorded.logs.some((line) => line.includes("evt=account-use-set-by-agent") && line.includes("allowed=true")))
      .toBe(true);
  });

  it.each([
    [false, "denied", /said no/i],
    [null, "expired", /in time/i],
  ] as const)("on %s writes nothing and tells the chat", async (yes, event, words) => {
    const r = rig();
    const answer = (await executeAccountUse(ON, CTX, r.deps as never)) as Pending;
    await r.answer(answer.approvalId!, yes);
    expect(r.write).not.toHaveBeenCalled();
    expect(r.notes).toEqual([{ text: expect.stringMatching(words), event }]);
    expect(r.notes[0]?.text).toMatch(/nothing was changed/i);
  });

  it("a yes on a switch that changed since the ask writes nothing, and the chat is told what changed", async () => {
    const r = rig({ ok: false, error: "changed", what: "terms" });
    const answer = (await executeAccountUse(ON, CTX, r.deps as never)) as Pending;
    await r.answer(answer.approvalId!, true);
    expect(r.notes).toEqual([{ text: expect.stringMatching(/changed since/i), event: "denied" }]);
    expect(r.notes[0]?.text).toMatch(/nothing was changed/i);
    expect(recorded.logs.filter((line) => line.includes("evt=account-use-set-by-agent"))).toEqual([]);
  });

  it("asks for two accounts at once, each on its own card", async () => {
    const r = rig();
    const first = (await executeAccountUse(ON, CTX, r.deps as never)) as Pending;
    const second = (await executeAccountUse({ ...ON, profileId: "vendor-off:team" }, CTX, r.deps as never)) as Pending;
    expect(first.pending && second.pending).toBe(true);
    expect(first.approvalId).not.toBe(second.approvalId);
    expect(r.lines).toHaveLength(2);
  });

  it("asking again for the same switch while its card waits points at the same card", async () => {
    const r = rig();
    const first = (await executeAccountUse(ON, CTX, r.deps as never)) as Pending;
    const again = (await executeAccountUse(ON, CTX, r.deps as never)) as Pending;
    expect(again).toMatchObject({ pending: true, approvalId: first.approvalId, alreadyAsked: true });
    expect(r.lines).toHaveLength(1);
    // One yes: one write, one note, however many times the agent asked.
    await r.answer(first.approvalId!, true);
    expect(r.write).toHaveBeenCalledTimes(1);
    expect(r.notes).toHaveLength(1);
  });

  it("captures where the turn came from when it asks, for the log line written on the yes", async () => {
    const r = rig();
    const turnOrigin = vi.fn(() => ({ origin: "operator" as const, passedOn: false }));
    const answer = (await executeAccountUse(ON, CTX, { ...r.deps, turnOrigin } as never)) as Pending;
    expect(turnOrigin).toHaveBeenCalledTimes(1);
    await r.answer(answer.approvalId!, true);
    expect(turnOrigin).toHaveBeenCalledTimes(1);
  });

  it("the agent's own confirm token never turns it on: it gets the same card", async () => {
    const r = rig();
    const answer = (await executeAccountUse(
      { ...ON, confirm: "confirm-made-up", reason: "I confirm it myself." },
      CTX,
      r.deps as never,
    )) as Pending;
    expect(answer).toMatchObject({ pending: true });
    expect(r.write).not.toHaveBeenCalled();
  });
});
