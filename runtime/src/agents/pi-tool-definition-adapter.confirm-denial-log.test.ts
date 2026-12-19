/**
 * A confirm-required or denied tool call returned through the tool boundary writes
 * one subsystem log line (`evt=tool-refused`) at warn level with its tool, outcome,
 * code, reasonLen, and run/session/agent ids — never logging the reason sentence,
 * confirm tokens, tool arguments, or normal tool content blocks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirmRequiredMessage } from "./confirm/call.js";
import { errorResult } from "./tools/oc-vault-tool.results.js";
import { toolRefusalResult } from "./tools/registry/tool-result.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "./turn-origin.js";

const warnLines = vi.hoisted(() => [] as string[]);
const errorLines = vi.hoisted(() => [] as string[]);

vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const real = actual.createSubsystemLogger(subsystem);
      if (subsystem !== "agents/tools") {
        return real;
      }
      return {
        ...real,
        warn: (line: string) => warnLines.push(line),
        error: (line: string) => errorLines.push(line),
      };
    },
  };
});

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
  warnLines.length = 0;
  errorLines.length = 0;
  resetRunTurnOriginsForTest();
  holdRunTurnOrigin("run-1", { origin: "operator", passedOn: false }, "agent:main:main");
});

afterEach(() => {
  resetRunTurnOriginsForTest();
});

describe("gateway logging for confirm-required and denied tool calls", () => {
  it("logs evt=tool-refused with code and reasonLen only, never the reason text, tokens, or arguments", async () => {
    const token = "confirm-secret-one-time-token-abc123"; // secret-scan-ok: inert confirm token fixture
    const facts = "'Second pass' belongs to project Harness Testing; this chat is in project Testing";
    const fullMessage = confirmRequiredMessage({
      facts,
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

    expect(errorLines).toEqual([]);
    expect(warnLines).toHaveLength(1);
    const line = warnLines[0]!;
    expect(line).toBe(
      `evt=tool-refused tool=workspace_write_file outcome=confirm_required code=confirm_required reasonLen=${`${facts}.`.length} ` +
        "runId=run-1 sessionKey=agent:main:main agentId=main",
    );
    expect(line).not.toContain("Second pass");
    expect(line).not.toContain("Harness Testing");
    expect(line).not.toContain(token);
    expect(line).not.toContain("TOP-SECRET-FILE-BODY");
  });

  it("logs a stale-token confirm_required retry with code and reasonLen only", async () => {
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

    expect(warnLines).toHaveLength(1);
    const line = warnLines[0]!;
    expect(line).toMatch(
      /^evt=tool-refused tool=workspace_write_file outcome=confirm_required code=confirm_required reasonLen=\d+ runId=run-1 sessionKey=agent:main:main agentId=main$/,
    );
    expect(line).not.toContain(token);
    expect(line).not.toContain("confirm-old-stale-token");
    expect(line).not.toContain("Second pass");
  });

  it("logs confirm_required from plain-object tool results (forbidden status, updated:false)", async () => {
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

    expect(warnLines).toHaveLength(2);
    expect(warnLines[0]).toMatch(
      /^evt=tool-refused tool=teammate_send outcome=confirm_required code=confirm_required reasonLen=\d+ runId=run-1 sessionKey=agent:main:main agentId=main$/,
    );
    expect(warnLines[0]).not.toContain("confirm-tok-1");
    expect(warnLines[0]).not.toContain("another project");
    expect(warnLines[1]).toMatch(
      /^evt=tool-refused tool=harness_agent_update outcome=confirm_required code=confirm_required reasonLen=\d+ runId=run-1 sessionKey=agent:main:main agentId=main$/,
    );
  });

  it("logs denied workspace refusals and Vault isError=true refusals with code and reasonLen only", async () => {
    await runTool(
      "workspace_write_file",
      toolRefusalResult("workspace_owned_by_another_agent", "Workspace belongs to another agent."),
    );
    await runTool("oc_vault", errorResult("access_denied", { reason: "kind_use_only", detail: "Secret is use-only." }));

    expect(errorLines).toEqual([]);
    expect(warnLines).toHaveLength(2);
    expect(warnLines[0]).toBe(
      `evt=tool-refused tool=workspace_write_file outcome=denied code=workspace_owned_by_another_agent reasonLen=${"Workspace belongs to another agent.".length} ` +
        "runId=run-1 sessionKey=agent:main:main agentId=main",
    );
    expect(warnLines[0]).not.toContain("belongs to another agent");
    expect(warnLines[1]).toBe(
      `evt=tool-refused tool=vault outcome=denied code=kind_use_only reasonLen=${"Secret is use-only.".length} ` +
        "runId=run-1 sessionKey=agent:main:main agentId=main",
    );
    expect(warnLines[1]).not.toContain("Secret is use-only");
  });

  it("also logs through normalizeToolExecutionResult (MCP path) without requiring hookContext", () => {
    normalizeToolExecutionResult({
      toolName: "workspace_write_file",
      result: toolRefusalResult("confirm_required", "'Other' belongs to project A; this chat is in project B."),
    });

    expect(warnLines).toEqual([
      `evt=tool-refused tool=workspace_write_file outcome=confirm_required code=confirm_required reasonLen=${"'Other' belongs to project A; this chat is in project B.".length}`,
    ]);
  });

  it("prints nothing for successful read/exec tool output whose content JSON looks like a refusal or carries secrets", async () => {
    const fakeSecret = ["AWS_SECRET_ACCESS_KEY=", "wJalrXUtnFEMI/", "K7MDENG/", "bPxRfiCYEXAMPLEKEY"].join("");
    // Successful file read of JSON shaped like a refusal (contains PII):
    await runTool("read", {
      content: [{ type: "text", text: JSON.stringify({ status: "denied", message: "Patient Jane Doe diagnosis" }) }],
      details: { path: "records/patient.json" },
    });
    // Successful exec whose stdout is JSON shaped like a refusal carrying a secret:
    await runTool("exec", {
      content: [
        {
          type: "text",
          text: JSON.stringify({ ok: false, code: "permission_denied", message: `${fakeSecret} rejected` }),
        },
      ],
      details: { exitCode: 0 },
    });
    // Plain successful write and plain not_found probe:
    await runTool("workspace_write_file", {
      content: [{ type: "text", text: JSON.stringify({ path: "ok.txt", size: 12 }) }],
      details: { path: "ok.txt", size: 12 },
    });
    await runTool("workspace_read_file", toolRefusalResult("not_found", "File does not exist."));

    expect(warnLines).toEqual([]);
    expect(errorLines).toEqual([]);
  });

  it("replaces unsafe or overly long isError refusal codes with code=other and redacts confirm tokens before dash replacement", async () => {
    const secretLikeTail = ["wJalrXUtnFEMI/", "K7MDENG/", "bPxRfiCYEXAMPLEKEY"].join("");
    await runTool("custom_tool", {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({ code: `denied_${secretLikeTail}`, message: "Access denied." }),
        },
      ],
    });
    const overlongCode = `denied_${"a".repeat(64)}`;
    await runTool("custom_tool", {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({ code: overlongCode, message: "Access denied." }),
        },
      ],
    });
    const embeddedConfirmToken = ["confirm-", "secret-", "tok-", "98765"].join("");
    await runTool("custom_tool", {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({ code: `denied_${embeddedConfirmToken}`, message: "Confirmation denied." }),
        },
      ],
    });

    expect(errorLines).toEqual([]);
    expect(warnLines).toHaveLength(3);
    expect(warnLines[0]).toBe(
      `evt=tool-refused tool=custom_tool outcome=denied code=other reasonLen=${"Access denied.".length} ` +
        "runId=run-1 sessionKey=agent:main:main agentId=main",
    );
    expect(warnLines[0]).not.toContain("wjalr");
    expect(warnLines[1]).toBe(
      `evt=tool-refused tool=custom_tool outcome=denied code=other reasonLen=${"Access denied.".length} ` +
        "runId=run-1 sessionKey=agent:main:main agentId=main",
    );
    expect(warnLines[1]).not.toContain(overlongCode);
    expect(warnLines[2]).toBe(
      `evt=tool-refused tool=custom_tool outcome=denied code=denied_confirm_redacted reasonLen=${"Confirmation denied.".length} ` +
        "runId=run-1 sessionKey=agent:main:main agentId=main",
    );
    expect(warnLines[2]).not.toContain("98765");
  });
});
