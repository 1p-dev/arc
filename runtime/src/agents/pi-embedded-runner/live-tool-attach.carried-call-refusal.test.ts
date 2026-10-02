/**
 * The call `tools_load` carries is answered like a direct call.
 *
 * Live on mai at 238aae5ff: in a chat that had not loaded
 * `workspace_list_files`, `tools_load({ tools: ["workspace_list_files"], call:
 * { workspaceId, pathh: "." } })` came back `{status:"ok", loaded:[...]}`. The
 * argument check refused `pathh` correctly, the autoload caught the refusal,
 * logged "loaded but its call failed" and handed back the bare load result, so
 * the model never learnt that its call did not run or why. The target here is
 * built by the real tool adapter, so its preparation and check are the ones a
 * direct call meets.
 */
import { describe, expect, it, vi } from "vitest";
import { detectToolFailure } from "../memory/turn-failures.js";
import { toToolDefinitions } from "../pi-tool-definition-adapter.js";
import { jsonResult } from "../tools/common.js";
import { createLiveToolAttach } from "./live-tool-attach.js";

type Tool = {
  name: string;
  description?: string;
  parameters?: never;
  prepareArguments?: (args: unknown) => unknown;
  execute?: (...args: never[]) => unknown;
};

function listFilesTool(execute: (...args: unknown[]) => Promise<unknown>): Tool {
  const [definition] = toToolDefinitions([
    {
      name: "workspace_list_files",
      label: "List Files",
      description: "list",
      parameters: {
        type: "object",
        required: ["workspaceId"],
        properties: { workspaceId: { type: "string" }, path: { type: "string" } },
      } as never,
      execute: execute as never,
    },
  ]);
  return definition as unknown as Tool;
}

async function loadAndCall(target: Tool, call: Record<string, unknown>) {
  const loadResult = {
    content: [{ type: "text", text: JSON.stringify({ status: "ok", loaded: ["workspace_list_files"] }) }],
    details: { status: "ok", loaded: ["workspace_list_files"] },
    addedToolNames: ["workspace_list_files"],
  };
  const attach = createLiveToolAttach<Tool>({
    resolveDefs: (names) => (names.includes("workspace_list_files") ? [target] : []),
    allowedToolNames: new Set(["tools_load"]),
    loadableToolNames: new Set(["workspace_list_files"]),
  });
  const toolsLoad = attach
    .wrapTools([{ name: "tools_load", execute: (async () => loadResult) as never }])
    .find((tool) => tool.name === "tools_load");
  if (!toolsLoad?.execute) {
    throw new Error("tools_load missing from the wrapped set");
  }
  attach.setAgent({ state: { tools: [] } });
  // Positional, as the runner calls a tool: (toolCallId, params, signal, onUpdate).
  return (await (toolsLoad.execute as unknown as (...a: unknown[]) => Promise<unknown>)(
    "call-pathh",
    { tools: ["workspace_list_files"], call },
    undefined,
    undefined,
  )) as {
    content: Array<{ type: string; text?: string }>;
    details?: Record<string, unknown>;
    addedToolNames?: string[];
  };
}

describe("tools_load's carried call", () => {
  it("answers a refused argument with the coded refusal, and says the tool is loaded", async () => {
    const execute = vi.fn(async (_id: unknown, _params: unknown) => jsonResult({ status: "ok", files: [] }));

    const result = await loadAndCall(listFilesTool(execute), { workspaceId: "ws-1", pathh: "." });

    expect(execute).not.toHaveBeenCalled();
    expect(result.details).toMatchObject({
      status: "error",
      tool: "workspace_list_files",
      error: "invalid_argument",
      refusal: true,
    });
    expect(String(result.details?.message)).toContain(
      "`pathh` is not a parameter of workspace_list_files; did you mean `path`?",
    );
    expect(result.content.at(-1)?.text).toBe(
      "workspace_list_files is loaded and attached to this run; call it directly.",
    );
    // The new schema is still declared to the provider.
    expect(result.addedToolNames).toEqual(["workspace_list_files"]);
    // A refusal, so the save_memory nudge stays quiet.
    expect(
      detectToolFailure({ toolName: "tools_load", isError: true, result: result.content, details: result.details })
        ?.exploratory,
    ).toBe(true);
  });

  it("runs a carried call the tool can take, with its arguments as a direct call gets them", async () => {
    const execute = vi.fn(async (_id: unknown, _params: unknown) => jsonResult({ status: "ok", files: [] }));

    const result = await loadAndCall(listFilesTool(execute), { workspace_id: "ws-1", path: "." });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[1]).toEqual({ workspaceId: "ws-1", path: "." });
    expect(result.details).toMatchObject({ status: "ok" });
  });
});
