/**
 * A confirm-required or denied tool call returned through the tool boundary writes
 * one gateway log line at warn level with its tool, code, run/session/agent ids,
 * and reason, without logging tool arguments or one-time confirm tokens.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirmRequiredMessage } from "./confirm/call.js";
import { errorResult } from "./tools/oc-vault-tool.results.js";
import { toolRefusalResult } from "./tools/registry/tool-result.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "./turn-origin.js";

const { logErrorMock, logWarnMock } = vi.hoisted(() => ({
  logErrorMock: vi.fn(),
  logWarnMock: vi.fn(),
}));

vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logError: (message: string) => logErrorMock(message),
  logWarn: (message: string) => logWarnMock(message),
}));

const { normalizeToolExecutionResult, toToolDefinitions } = await import("./pi-tool-definition-adapter.js");

type AnyTool = Parameters<typeof toToolDefinitions>[0][number];

function toolReturning(name: string, result: unknown): AnyTool {
  return {
    name,
    description: name,
    parameters: { type: "object", properties: {} },
    execute: async () => result,
  } as unknown as AnyTool;
}

async function runTool(
  name: string,
  result: unknown,
  params: Record<string, unknown> = {},
  hookContext: { runId?: string; sessionKey?: string; agentId?: string } = {
    runId: "run-1",
    sessionKey: "agent:main:main",
    agentId: "main",
  },
) {
  const [definition] = toToolDefinitions([toolReturning(name, result)], { hookContext });
  if (!definition) {
    throw new Error("missing tool definition");
  }
  return await definition.execute("call-1", params, undefined, undefined, {} as never);
}

beforeEach(() => {
  logErrorMock.mockReset();
  logWarnMock.mockReset();
  resetRunTurnOriginsForTest();
  holdRunTurnOrigin("run-1", { origin: "operator", passedOn: false }, "agent:main:main");
});

afterEach(() => {
  resetRunTurnOriginsForTest();
});

describe("gateway logging for confirm-required and denied tool calls", () => {
  it("logs a confirm_required tool result with its reason, without leaking confirm tokens or call arguments", async () => {
    const token = "confirm-secret-one-time-token-abc123"; // secret-scan-ok: inert confirm token fixture
    const fullMessage = confirmRequiredMessage({
      facts: "'Second pass' belongs to project Harness Testing; this chat is in project Testing",
      tool: "workspace_write_file",
      token,
      intent: "reach it",
      factsChanged: "the workspace's projects changed",
    }).slice("confirm_required: ".length);

    await runTool("workspace_write_file", toolRefusalResult("confirm_required", fullMessage), {
      workspaceId: "ws-1",
      path: "secret.txt",
      content: "TOP-SECRET-FILE-BODY",
    });

    expect(logErrorMock).not.toHaveBeenCalled();
    expect(logWarnMock).toHaveBeenCalledTimes(1);
    const line = logWarnMock.mock.calls[0]?.[0] as string;
    expect(line).toBe(
      "tools: workspace_write_file confirm_required code=confirm_required runId=run-1 sessionKey=agent:main:main agentId=main: " +
        "'Second pass' belongs to project Harness Testing; this chat is in project Testing.",
    );
    expect(line).not.toContain(token);
    expect(line).not.toContain("TOP-SECRET-FILE-BODY");
  });

  it("logs a stale-token confirm_required retry with why the token was refused", async () => {
    const token = "confirm-fresh-token-xyz789"; // secret-scan-ok: inert confirm token fixture
    const fullMessage = confirmRequiredMessage({
      facts: "'Second pass' belongs to project Harness Testing; this chat is in project Testing",
      tool: "workspace_write_file",
      token,
      intent: "reach it",
      factsChanged: "the workspace's projects changed",
      refused: { refusal: "other-run" },
    }).slice("confirm_required: ".length);

    await runTool("workspace_write_file", toolRefusalResult("confirm_required", fullMessage), {
      confirm: "confirm-old-stale-token",
      reason: "retry",
    });

    expect(logWarnMock).toHaveBeenCalledTimes(1);
    const line = logWarnMock.mock.calls[0]?.[0] as string;
    expect(line).toContain("workspace_write_file confirm_required code=confirm_required");
    expect(line).toContain("The token sent was not taken: that token was issued to another chat or another run.");
    expect(line).not.toContain(token);
    expect(line).not.toContain("confirm-old-stale-token");
  });

  it("logs confirm_required from non-standard shapes (forbidden status, ok:false, updated:false)", async () => {
    await runTool("teammate_send", {
      status: "forbidden",
      error: "confirm_required",
      message: 'Taking on work from another project needs confirmation. confirm: "confirm-tok-1"',
    });
    await runTool("harness_agent_update", {
      updated: false,
      error: "confirm_required",
      message: "Widening machine reach needs confirmation.",
    });

    expect(logWarnMock).toHaveBeenCalledTimes(2);
    expect(logWarnMock.mock.calls[0]?.[0]).toContain("teammate_send confirm_required code=confirm_required");
    expect(logWarnMock.mock.calls[0]?.[0]).not.toContain("confirm-tok-1");
    expect(logWarnMock.mock.calls[1]?.[0]).toContain("harness_agent_update confirm_required code=confirm_required");
  });

  it("logs denied workspace and Vault tool refusals with their code and reason", async () => {
    await runTool(
      "workspace_write_file",
      toolRefusalResult("workspace_owned_by_another_agent", "Workspace belongs to another agent."),
    );
    await runTool("oc_vault", errorResult("access_denied", { reason: "kind_use_only", detail: "Secret is use-only." }));

    expect(logErrorMock).not.toHaveBeenCalled();
    expect(logWarnMock).toHaveBeenCalledTimes(2);
    expect(logWarnMock.mock.calls[0]?.[0]).toBe(
      "tools: workspace_write_file denied code=workspace_owned_by_another_agent runId=run-1 sessionKey=agent:main:main agentId=main: Workspace belongs to another agent.",
    );
    expect(logWarnMock.mock.calls[1]?.[0]).toContain("vault denied code=kind_use_only");
    expect(logWarnMock.mock.calls[1]?.[0]).toContain("Secret is use-only.");
  });

  it("also logs through normalizeToolExecutionResult (MCP path) without requiring hookContext", () => {
    normalizeToolExecutionResult({
      toolName: "workspace_write_file",
      result: toolRefusalResult("confirm_required", "'Other' belongs to project A; this chat is in project B."),
    });

    expect(logWarnMock).toHaveBeenCalledTimes(1);
    expect(logWarnMock.mock.calls[0]?.[0]).toBe(
      "tools: workspace_write_file confirm_required code=confirm_required: 'Other' belongs to project A; this chat is in project B.",
    );
  });

  it("writes nothing for successful tool results or plain not_found probes", async () => {
    await runTool("workspace_write_file", {
      content: [{ type: "text", text: JSON.stringify({ path: "ok.txt", size: 12 }) }],
      details: { path: "ok.txt", size: 12 },
    });
    await runTool("workspace_read_file", toolRefusalResult("not_found", "File does not exist."));

    expect(logWarnMock).not.toHaveBeenCalled();
    expect(logErrorMock).not.toHaveBeenCalled();
  });
});
