import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";

// providers action=account_use for the "Unattended work" and "Other people's use" switches (Use in Arc, T-1206, step 7):
// the same operator card as "Use in Arc" to turn one on, and nothing to turn one off.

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

describe("providers account_use: unattended and others", () => {
  beforeEach(() => {
    clearConfirmTokensForTest();
    clearTakeOnCardsForTest();
    recorded.calls = [];
    recorded.logs = [];
  });

  it.each(["unattended", "others"] as const)("turns %s off at once, with no card", async (use) => {
    const d = deps();
    const answer = await executeAccountUse(
      { action: "account_use", profileId: "vendor-off:plan", allowed: false, use },
      CTX,
      d as never,
    );
    expect(answer).toMatchObject({ status: "ok", use });
    expect(d.write).toHaveBeenCalledWith(expect.objectContaining({ kind: use, allowed: false }));
    expect(recorded.calls).toEqual([]);
  });

  it.each(["unattended", "others"] as const)("turns %s on only with the operator's yes on the card", async (use) => {
    const d = deps();
    const call = { action: "account_use", profileId: "vendor-off:plan", allowed: true, use };
    const notes: string[] = [];
    const card = (askOperator: () => Promise<boolean | null>) => ({
      askOperator,
      deliverNote: async (params: { input: { text: string } }) => void notes.push(params.input.text),
      recordNote: async (params: { text: string }) => void notes.push(params.text),
      askingOrigin: () => ({ origin: "operator" as const, passedOn: false }),
    });
    // The turn does not wait for the card (T-1207): the answer comes to the chat as a note.
    const no = await executeAccountUse(call, CTX, { ...d, card: card(async () => false) } as never);
    expect(no).toMatchObject({ status: "ok", use, pending: true });
    await vi.waitFor(() => expect(notes).toHaveLength(1));
    expect(d.write).not.toHaveBeenCalled();
    const askOperator = vi.fn(async () => true);
    const yes = await executeAccountUse(call, CTX, { ...d, card: card(askOperator) } as never);
    expect(yes).toMatchObject({ status: "ok", use, pending: true });
    await vi.waitFor(() => expect(notes).toHaveLength(2));
    expect(askOperator).toHaveBeenCalledWith(
      expect.objectContaining({ line: expect.stringMatching(/^Turn on "(Unattended work|Other people's use)" for /) }),
    );
    expect(d.write).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: use,
        allowed: true,
        by: "agent:main:main: approved by the operator on the card",
      }),
    );
  });

  it("a sign-in held on a computer has neither switch", async () => {
    for (const use of ["unattended", "others"] as const) {
      expect(
        await executeAccountUse(
          { action: "account_use", profileId: "vendor-off:node-1", allowed: false, use },
          CTX,
          deps() as never,
        ),
      ).toMatchObject({ status: "error", error: "no_switch" });
    }
  });
});
