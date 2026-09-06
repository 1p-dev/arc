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

vi.mock("./tools/nodes-utils.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listNodes: (...args: unknown[]) => listNodes(...(args as [])),
}));

const { createExecTool } = await import("./bash-tools.exec.js");

beforeEach(() => {
  listNodes.mockClear();
  listNodes.mockResolvedValue([]);
});

describe("exec host=node with no computer attached", () => {
  it("refuses, naming the policy and the empty registry, and says the gateway did not run it", async () => {
    const tool = createExecTool({ security: "full", ask: "off" });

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
