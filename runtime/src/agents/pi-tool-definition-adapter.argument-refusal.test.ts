/**
 * The agent's own malformed call is a refusal, never a lesson to save.
 *
 * v0.3.280 shakedown on the Kubernetes dev tenant: a `context_search` call with
 * an argument its schema refused came back as "Validation failed for tool ...",
 * the save_memory nudge read that as a fault, and main went off to write a
 * memory about it through Engram. The runner validates arguments before the
 * tool runs and keeps only the error's message, so these tests drive the real
 * runner (`agentLoop`) over the real adapter, with a scripted model, and read
 * the tool result the way the nudge does.
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { describe, expect, it, vi } from "vitest";
import { detectToolFailure } from "./memory/turn-failures.js";
import { runOneToolCall, type ToolResultMessage, toolResultText } from "./test-helpers/faux-tool-call.js";
import { jsonResult, ToolInputError } from "./tools/common.js";

/** What the save_memory nudge reads, in the shape `before_message_write` passes. */
function nudgeVerdict(message: ToolResultMessage) {
  return detectToolFailure({
    toolName: message.toolName,
    isError: message.isError,
    result: message.content,
    details: message.details,
  });
}

function searchTool(execute: AgentTool["execute"]): AgentTool {
  return {
    name: "context_search",
    label: "Context Search",
    description: "search",
    parameters: {
      type: "object",
      properties: {
        brief: { type: "string" },
        query: { type: "string" },
        limit: { type: "number" },
      },
      required: ["query"],
    } as never,
    execute,
  };
}

describe("an argument the schema refuses", () => {
  it("never runs the tool and never arms the save_memory nudge", async () => {
    const execute = vi.fn(async (_id: string, _params: unknown) => jsonResult({ status: "ok" }));
    const result = await runOneToolCall(searchTool(execute), { query: "deploy notes", limit: "lots" });

    expect(execute).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    // The model still reads which argument was wrong.
    expect(toolResultText(result)).toContain("limit");
    const verdict = nudgeVerdict(result);
    expect(verdict).not.toBeNull();
    expect(verdict?.exploratory).toBe(true);
  });

  it("treats a missing required argument the same way", async () => {
    const execute = vi.fn(async (_id: string, _params: unknown) => jsonResult({ status: "ok" }));
    const result = await runOneToolCall(searchTool(execute), { brief: "looking for the deploy notes" });

    expect(execute).not.toHaveBeenCalled();
    expect(toolResultText(result)).toContain("query");
    expect(nudgeVerdict(result)?.exploratory).toBe(true);
  });

  it("runs the tool with arguments the schema accepts", async () => {
    const execute = vi.fn(async (_id: string, _params: unknown) => jsonResult({ status: "ok" }));
    const result = await runOneToolCall(searchTool(execute), { query: "deploy notes", limit: 5 });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[1]).toEqual({ query: "deploy notes", limit: 5 });
    expect(nudgeVerdict(result)).toBeNull();
  });
});

describe("a tool that refuses its input itself", () => {
  it("is a refusal when it throws ToolInputError", async () => {
    const result = await runOneToolCall(
      searchTool(async () => {
        throw new ToolInputError("query required");
      }),
      { query: " " },
    );

    // The boundary answers a thrown error with an error envelope; the runtime
    // aligns `isError` from it later, so the envelope is what is read here.
    expect(toolResultText(result)).toContain("query required");
    expect(nudgeVerdict(result)?.exploratory).toBe(true);
  });

  it("still arms the nudge for a real failure", async () => {
    const result = await runOneToolCall(
      searchTool(async () => {
        throw new Error("search index is locked by another writer");
      }),
      { query: "deploy notes" },
    );

    const verdict = nudgeVerdict(result);
    expect(verdict).not.toBeNull();
    expect(verdict?.exploratory).toBe(false);
  });
});

/**
 * Unknown parameters, from the same shakedown: `workspace_id` for
 * `workspaceId` wrote into the project's default Workspace, and a nested
 * `settings` object on `memory_system_settings_set` answered "Updated" and
 * changed nothing. Both ran; neither should have run as it did.
 */
describe("a parameter the tool does not take", () => {
  function writeTool(execute: AgentTool["execute"]): AgentTool {
    return {
      name: "workspace_write_file",
      label: "Write File",
      description: "write",
      parameters: {
        type: "object",
        required: ["path", "content"],
        properties: {
          workspaceId: { type: "string", description: "Omit for the project's default Workspace." },
          path: { type: "string" },
          content: { type: "string" },
        },
      } as never,
      execute,
    };
  }

  function settingsTool(execute: AgentTool["execute"]): AgentTool {
    return {
      name: "memory_system_settings_set",
      label: "Set Memory System Settings",
      description: "settings",
      parameters: {
        type: "object",
        required: ["slug"],
        properties: {
          slug: { type: "string" },
          threshold_files: { type: "integer" },
          threshold_minutes: { type: "integer" },
          enabled: { type: "boolean" },
        },
      } as never,
      execute,
    };
  }

  it("reads the other spelling of a declared parameter as that parameter", async () => {
    const execute = vi.fn(async (_id: string, _params: unknown) => jsonResult({ status: "ok" }));
    await runOneToolCall(writeTool(execute), { workspace_id: "ws-2", path: "notes.md", content: "hello" });

    expect(execute).toHaveBeenCalledTimes(1);
    // The write goes where it was aimed, not into the default Workspace.
    expect(execute.mock.calls[0]?.[1]).toEqual({ workspaceId: "ws-2", path: "notes.md", content: "hello" });
  });

  it("refuses an undeclared object instead of answering a no-op as done", async () => {
    const execute = vi.fn(async (_id: string, _params: unknown) => jsonResult({ status: "ok", message: "Updated." }));
    const result = await runOneToolCall(settingsTool(execute), {
      slug: "team-notes",
      settings: { sleep: { enabled: true } },
    });

    expect(execute).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    const text = toolResultText(result);
    expect(text).toContain("`settings` is not a parameter of memory_system_settings_set");
    expect(text).toContain("threshold_files");
    expect(nudgeVerdict(result)?.exploratory).toBe(true);
  });

  it("names the parameter a typo meant", async () => {
    const execute = vi.fn(async (_id: string, _params: unknown) => jsonResult({ status: "ok" }));
    const result = await runOneToolCall(writeTool(execute), { workspcaeId: "ws-2", path: "notes.md", content: "x" });

    expect(execute).not.toHaveBeenCalled();
    expect(toolResultText(result)).toContain("did you mean `workspaceId`?");
  });

  it("lets a tool that takes free-form keys keep them", async () => {
    const execute = vi.fn(async (_id: string, _params: unknown) => jsonResult({ status: "ok" }));
    const tool: AgentTool = {
      name: "cron",
      label: "Cron",
      description: "cron",
      parameters: { type: "object", properties: { action: { type: "string" } }, additionalProperties: true } as never,
      execute,
    };
    await runOneToolCall(tool, { action: "add", project_id: "p-1", schedule: "0 9 * * *" });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[1]).toEqual({ action: "add", project_id: "p-1", schedule: "0 9 * * *" });
  });
});
