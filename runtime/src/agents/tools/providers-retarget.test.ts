import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// providers action=retarget (router plan B-7): an agent moves a connection's references only through the confirm
// step, the token applies exactly the dry run it was shown, and a sandboxed session cannot use it.

const recorded = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>>, logs: [] as string[] }));
vi.mock("../../logging/subsystem.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../logging/subsystem.js")>()),
  createSubsystemLogger: () => ({
    info: (line: string) => recorded.logs.push(line),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
  }),
}));
vi.mock("../confirm/record.js", () => ({
  recordConfirmedCall: async (call: Record<string, unknown>) => {
    recorded.calls.push(call);
  },
}));

const { clearConfirmTokensForTest } = await import("../confirm/tokens.js");
const { executeRetarget } = await import("./providers-retarget.js");
const { maiShapedInstall, PINNED } = await import("../providers/retarget/retarget.test-helpers.js");
const { readRoutingTable, setRoutingDbPathForTests } = await import("../routing/store.js");

const CTX = { sessionKey: "agent:main:main", runId: "run-1", agentId: "main" };
const CALL = { action: "retarget", provider: "1p-provider", to: "player-one-provider" };

function defaultModels(): string[] | undefined {
  const route = readRoutingTable().default;
  return route && "models" in route ? route.models : undefined;
}

function tokenOf(answer: { message?: string }): string {
  const match = /confirm: "([^"]+)"/.exec(answer.message ?? "");
  return match?.[1] ?? "";
}

describe("providers retarget", () => {
  beforeEach(() => {
    clearConfirmTokensForTest();
    recorded.calls = [];
    recorded.logs = [];
  });
  afterEach(() => {
    setRoutingDbPathForTests(null);
  });

  it("answers the dry run with confirm_required, and writes nothing", async () => {
    const install = await maiShapedInstall();
    const answer = (await executeRetarget(CALL, CTX, install.stores)) as Record<string, unknown>;
    expect(answer).toMatchObject({ status: "error", error: "confirm_required" });
    expect((answer.plan as { references: unknown[] }).references.length).toBeGreaterThan(10);
    expect(tokenOf(answer)).toMatch(/^confirm-/);
    // The confirm says what the move costs: how the target's account bills and where it stands for chat.
    expect(String(answer.message)).toContain("player-one-provider:default bills as Included");
    // And what it leaves for other tools: the harness agent and the cron job that still name the old connection.
    expect(String(answer.message)).toContain(
      "2 kept: harness agent coder (1p-provider/claude-opus-5-5), cron job Morning summary",
    );
    expect(install.writes).toEqual({ config: 0, sessions: 0 });
    expect(defaultModels()).toContain("1p-provider/claude-sonnet-5-5[high]");
  });

  it("applies with the token and a reason, and records who confirmed it and why", async () => {
    const install = await maiShapedInstall();
    const first = (await executeRetarget(CALL, CTX, install.stores)) as Record<string, unknown>;
    const done = (await executeRetarget(
      { ...CALL, confirm: tokenOf(first), reason: "moving the Claude fallback to Player One" },
      CTX,
      install.stores,
    )) as Record<string, unknown>;
    expect(done).toMatchObject({ status: "ok", from: "1p-provider", to: "player-one-provider" });
    expect(String(done.note)).toContain("2 kept: harness agent coder");
    expect(String(done.note)).toContain("Change them on their own page before you disconnect.");
    expect(install.session(PINNED).providerOverride).toBe("player-one-provider");
    expect(defaultModels()).toContain("player-one-provider/claude-sonnet-5-5[high]");
    expect(recorded.calls).toHaveLength(1);
    expect(recorded.calls[0]).toMatchObject({
      kind: "providers:retarget",
      reason: "moving the Claude fallback to Player One",
    });
  });

  it("asks for a reason, and does not spend the token", async () => {
    const install = await maiShapedInstall();
    const first = (await executeRetarget(CALL, CTX, install.stores)) as Record<string, unknown>;
    const noReason = (await executeRetarget({ ...CALL, confirm: tokenOf(first) }, CTX, install.stores)) as Record<
      string,
      unknown
    >;
    expect(noReason).toMatchObject({ error: "confirm_reason_required" });
    expect(install.writes.sessions).toBe(0);
    const done = await executeRetarget({ ...CALL, confirm: tokenOf(first), reason: "why" }, CTX, install.stores);
    expect(done).toMatchObject({ status: "ok" });
  });

  it("asks again when the references changed since the dry run it confirmed", async () => {
    const install = await maiShapedInstall();
    const first = (await executeRetarget(CALL, CTX, install.stores)) as Record<string, unknown>;
    install.changeConfig((config) => {
      (config.agents as { defaults: { model: { primary: string } } }).defaults.model.primary =
        "1p-provider/claude-haiku-5-5";
    });
    const again = (await executeRetarget(
      { ...CALL, confirm: tokenOf(first), reason: "why" },
      CTX,
      install.stores,
    )) as Record<string, unknown>;
    expect(again).toMatchObject({ error: "confirm_required" });
    expect(String(again.message)).toContain("references changed");
    expect(install.writes).toEqual({ config: 0, sessions: 0 });
  });

  it("does not take a token issued to another chat's run", async () => {
    const install = await maiShapedInstall();
    const first = (await executeRetarget(CALL, CTX, install.stores)) as Record<string, unknown>;
    const other = await executeRetarget(
      { ...CALL, confirm: tokenOf(first), reason: "why" },
      { ...CTX, sessionKey: "agent:other:main", runId: "run-2" },
      install.stores,
    );
    expect(other).toMatchObject({ error: "confirm_required" });
    expect(install.writes.sessions).toBe(0);
  });

  it("answers dryRun with the plan alone", async () => {
    const install = await maiShapedInstall();
    const answer = await executeRetarget({ ...CALL, dryRun: true }, CTX, install.stores);
    expect(answer).toMatchObject({ status: "ok", plan: { from: "1p-provider", to: "player-one-provider" } });
    expect(install.writes).toEqual({ config: 0, sessions: 0 });
  });

  it("is not available to a sandboxed session", async () => {
    const install = await maiShapedInstall();
    const answer = await executeRetarget(CALL, { ...CTX, sandboxed: true }, install.stores);
    expect(answer).toMatchObject({ status: "error", error: "sandboxed" });
  });
});
