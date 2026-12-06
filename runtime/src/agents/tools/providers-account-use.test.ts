import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";

// providers action=account_use (Use in Arc, T-1206): an agent turns a use switch off at once, and on only through the
// account:use confirm card, whose facts carry the provider's warning; each change logs evt=account-use-set-by-agent.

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

describe("providers account_use", () => {
  beforeEach(() => {
    clearConfirmTokensForTest();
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

  it("turning it on asks first, with the provider's warning and date, and writes nothing", async () => {
    const d = deps();
    const answer = (await executeAccountUse(
      { action: "account_use", profileId: "vendor-off:plan", allowed: true },
      CTX,
      d as never,
    )) as unknown as { error: string; message: string };
    expect(answer.error).toBe("confirm_required");
    expect(answer.message).toContain("Its terms limit other apps. (Last checked: December 2026)");
    expect(d.write).not.toHaveBeenCalled();
  });

  it("turns it on with the token and a reason, recording the card", async () => {
    const d = deps();
    const call = { action: "account_use", profileId: "vendor-off:plan", allowed: true };
    const first = (await executeAccountUse(call, CTX, d as never)) as unknown as { message: string };
    const token = /confirm: "([^"]+)"/.exec(first.message)?.[1];
    expect(token).toBeDefined();
    const second = await executeAccountUse({ ...call, confirm: token, reason: "The operator asked." }, CTX, d as never);
    expect(second).toMatchObject({ status: "ok" });
    expect(d.write).toHaveBeenCalledWith(
      expect.objectContaining({ allowed: true, kind: "arc", by: "agent:main:main: The operator asked." }),
    );
    expect(recorded.calls).toEqual([expect.objectContaining({ kind: "account:use", reason: "The operator asked." })]);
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
