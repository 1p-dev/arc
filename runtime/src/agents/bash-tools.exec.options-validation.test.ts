import { describe, expect, it } from "vitest";
import { createExecTool } from "./bash-tools.exec.js";
import { ToolInputError } from "./tools/common.js";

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
    ).rejects.toThrow(`Invalid exec ${name} ${JSON.stringify(value)}. Expected one of: ${allowed}.`);
  });

  // Test arc 7 (dev host, 2026-11-11): a heredoc with NULs as placeholders met
  // Node's "The argument 'args[1]' must be a string without null bytes".
  it.each([
    ["command", { command: "cat > guide.md <<'EOF'\nRun \u0000npm\u0000 first.\nEOF" }, "The command holds a NUL byte"],
    ["workdir", { command: "pwd", workdir: "/tmp/arc\u0000run" }, "workdir holds a NUL byte"],
    ["shell", { command: "pwd", shell: "/bin/ba\u0000sh" }, "shell holds a NUL byte"],
    ["env value", { command: "env", env: { TOKEN: "hunter2\u0000" } }, "env TOKEN holds a NUL byte"],
    ["env name", { command: "env", env: { "TO\u0000KEN": "hunter2" } }, "An env entry holds a NUL byte"],
  ] as const)("refuses a %s holding a NUL byte in a sentence, before anything runs", async (_name, args, sentence) => {
    const tool = createExecTool({ host: "gateway", security: "full", ask: "off" });

    const refusal = await tool.execute("nul-byte", args).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(ToolInputError);
    expect((refusal as Error).message).toContain(sentence);
    expect((refusal as Error).message).not.toContain("hunter2");
    expect((refusal as Error).message).not.toContain("\u0000");
  });
});
