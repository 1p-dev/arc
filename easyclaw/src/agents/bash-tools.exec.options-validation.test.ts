import { describe, expect, it } from "vitest";
import { createExecTool } from "./bash-tools.exec.js";

function enumValues(schema: unknown): unknown[] {
  return (schema as { enum?: unknown[] }).enum ?? [];
}

describe("exec option validation", () => {
  it("advertises only supported host, security and ask values", () => {
    const tool = createExecTool();
    const properties = (
      tool.parameters as {
        properties: Record<string, unknown>;
      }
    ).properties;

    expect(enumValues(properties.host)).toEqual(["sandbox", "gateway", "node"]);
    expect(enumValues(properties.security)).toEqual(["deny", "allowlist", "full"]);
    expect(enumValues(properties.ask)).toEqual(["off", "on-miss", "always"]);
  });

  it.each([
    ["host", "somewhere", "sandbox, gateway, node"],
    ["security", "unsafe", "deny, allowlist, full"],
    ["ask", "sometimes", "off, on-miss, always"],
  ] as const)("rejects an invalid %s value on direct execution", async (name, value, allowed) => {
    const tool = createExecTool({ host: "gateway", security: "full", ask: "off" });

    await expect(
      tool.execute("invalid-exec-option", {
        command: "echo should-not-run",
        [name]: value,
      }),
    ).rejects.toThrow(
      `Invalid exec ${name} ${JSON.stringify(value)}. Expected one of: ${allowed}.`,
    );
  });
});
