import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";

// providers action=account_use for the "Unattended work" and "Other people's use" switches (Use in Arc, T-1206, step 7):
// the same account:use confirm card as "Use in Arc" to turn one on, and nothing to turn one off.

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

  it.each(["unattended", "others"] as const)(
    "turns %s on only through the account:use card, recording it",
    async (use) => {
      const d = deps();
      const call = { action: "account_use", profileId: "vendor-off:plan", allowed: true, use };
      const first = (await executeAccountUse(call, CTX, d as never)) as unknown as { error: string; message: string };
      expect(first.error).toBe("confirm_required");
      expect(d.write).not.toHaveBeenCalled();
      const token = /confirm: "([^"]+)"/.exec(first.message)?.[1];
      expect(token).toBeDefined();
      const second = await executeAccountUse(
        { ...call, confirm: token, reason: "The operator asked." },
        CTX,
        d as never,
      );
      expect(second).toMatchObject({ status: "ok", use });
      expect(d.write).toHaveBeenCalledWith(expect.objectContaining({ kind: use, allowed: true }));
      expect(recorded.calls).toEqual([expect.objectContaining({ kind: "account:use" })]);
    },
  );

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
