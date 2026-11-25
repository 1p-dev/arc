import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * N4 and N5 of the 0.3.197 shakedown, at the tool boundary.
 *
 * N4: `host: "node"` on an instance with no attached computer returned an
 * ordinary approval preamble reading `Host: gateway`, naming no policy key and
 * no missing node -- byte-identical to a call that never asked for the node.
 * The caller could not tell "your computer is not here" from "your command ran
 * somewhere else".
 *
 * N5: the sandbox-fallback warning ("no sandbox runtime is available for this
 * session, so this command ran on the gateway host. Set tools.exec.host
 * explicitly...") appeared four times verbatim in the container log and zero
 * times in any tool result -- so the caller it addresses never saw it.
 */

const listNodes = vi.fn(async () => [] as unknown[]);

// Not about the exec memory guard: commands are admitted as on a host with
// memory to spare, so a loaded runner cannot refuse them (test/helpers/exec-admission.ts).
vi.mock("../infra/resource-exec-budget.js", async (importOriginal) =>
  (await import("../../test/helpers/exec-admission.js")).admitEveryExec(importOriginal),
);

vi.mock("./tools/nodes-utils.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listNodes: (...args: unknown[]) => listNodes(...(args as [])),
}));

const { createExecTool } = await import("./bash-tools.exec.js");
const { holdRunTurnOrigin } = await import("./turn-origin.js");

/**
 * The real caller: a turn of the operator's own dashboard chat. Production builds exec with the run's session and run
 * id (`pi-tools.ts:442-448`, from `attempt.ts:1979-1981`) and holds the run's origin (`run.ts:505`), so exec
 * host=node passes the inside rule and meets the node registry.
 */
function operatorTurn(): { sessionKey: string; runId: string } {
  holdRunTurnOrigin("run-node-host-operator", { origin: "operator", passedOn: false }, "agent:main:main");
  return { sessionKey: "agent:main:main", runId: "run-node-host-operator" };
}

beforeEach(() => {
  listNodes.mockClear();
  listNodes.mockResolvedValue([]);
});

describe("exec host=node with no computer attached", () => {
  it("refuses, naming the policy and the empty registry, and says the gateway did not run it", async () => {
    const tool = createExecTool({ security: "full", ask: "off", operatorDeviceTurn: operatorTurn() });

    await expect(
      tool.execute("node-host-unavailable", { command: "echo shake197-hostcheck", host: "node" }),
    ).rejects.toThrow(/tools\.exec\.nodeHost/);
    await expect(
      tool.execute("node-host-unavailable-2", { command: "echo shake197-hostcheck", host: "node" }),
    ).rejects.toThrow(/did NOT run on the gateway host/);
    // It reached the node path at all: the request was not quietly resolved to
    // the gateway before the registry was consulted.
    expect(listNodes).toHaveBeenCalled();
  });

  /**
   * The 0.3.201 shakedown's Reading D (N3). The driver sent
   * `exec({command, host:"node", yieldMs})` with NO `elevated` key and was told
   * "requested node with elevated: true ... Drop elevated" -- advice it could
   * not follow, on a flag it never set -- while the true reason (no computer is
   * attached) went unsaid. Its control settled it: the same command WITH
   * `elevated:true` returned a byte-identical string, so the two cases were
   * indistinguishable from the caller's side.
   *
   * The agent here carries a DEFAULT elevation and the call asks for nothing:
   * exactly the tenant's shape.
   */
  it("does not blame elevation the caller never requested; it names the empty registry", async () => {
    const tool = createExecTool({
      security: "full",
      ask: "off",
      elevated: { enabled: true, allowed: true, defaultLevel: "on" },
      operatorDeviceTurn: operatorTurn(),
    });

    await expect(
      tool.execute("inherited-elevated-node", { command: "echo shake201-hostcheck", host: "node" }),
    ).rejects.toThrow(/the node registry is empty/);
    await expect(
      tool.execute("inherited-elevated-node-2", { command: "echo shake201-hostcheck", host: "node" }),
    ).rejects.toThrow(/tools\.exec\.nodeHost/);
    // The node path was reached: an inherited default did not divert the
    // request to the gateway branch before the registry was consulted.
    expect(listNodes).toHaveBeenCalled();
  });

  /**
   * The other half of the same control: the two cases must NOT be
   * byte-identical any more. Explicit elevation keeps its own message.
   */
  it("keeps the two refusals distinct, so the caller can tell them apart", async () => {
    const withDefault = createExecTool({
      security: "full",
      ask: "off",
      elevated: { enabled: true, allowed: true, defaultLevel: "on" },
    });
    const inherited = await withDefault
      .execute("distinct-inherited", { command: "echo shake201-hostcheck", host: "node" })
      .then(
        () => "",
        (error: unknown) => String((error as Error).message),
      );
    const explicit = await withDefault
      .execute("distinct-explicit", { command: "echo shake201-hostcheck", host: "node", elevated: true })
      .then(
        () => "",
        (error: unknown) => String((error as Error).message),
      );

    expect(inherited).not.toBe("");
    expect(explicit).not.toBe("");
    expect(inherited).not.toBe(explicit);
    expect(explicit).toContain("elevated commands run on the gateway host by design");
    expect(inherited).not.toContain("elevated");
  });

  it("refuses a node request made with elevated instead of taking the gateway silently", async () => {
    const tool = createExecTool({
      security: "full",
      ask: "off",
      elevated: { enabled: true, allowed: true, defaultLevel: "on" },
    });

    await expect(
      tool.execute("elevated-node", { command: "echo shake197-hostcheck", host: "node", elevated: true }),
    ).rejects.toThrow(/elevated commands run on the gateway host by design/);
    // Refused before anything was dispatched anywhere.
    expect(listNodes).not.toHaveBeenCalled();
  });
});

describe("the sandbox-fallback warning", () => {
  it("reaches the caller in the tool result, not only the operator's log", async () => {
    // No configured host and no sandbox runtime: the state that produced the
    // four log lines and zero result lines on the tenant.
    const tool = createExecTool({ security: "full", ask: "off" });

    const result = await tool.execute("sandbox-fallback", { command: "echo shake197-warning" });
    const text = JSON.stringify(result);

    expect(text).toContain("no sandbox runtime is available for this session, so this command ran on the gateway host");
    expect(text).toContain("Set tools.exec.host explicitly");
    expect(text).toContain("shake197-warning");
  });

  it("says it once per tool instance, so it cannot prefix every exec output", async () => {
    const tool = createExecTool({ security: "full", ask: "off" });

    await tool.execute("sandbox-fallback-1", { command: "echo one" });
    const second = await tool.execute("sandbox-fallback-2", { command: "echo two" });

    expect(JSON.stringify(second)).not.toContain("no sandbox runtime is available for this session");
  });
});
