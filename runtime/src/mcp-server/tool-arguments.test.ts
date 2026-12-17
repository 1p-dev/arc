import { describe, expect, it } from "vitest";
import { z } from "zod";
import { readOldParameterNames } from "../agents/tools/old-parameter-names.js";
import { toolArgumentRefusalError } from "../agents/tools/tool-arguments.js";
import { type McpCheckableTool, prepareCheckedMcpToolArguments } from "./tool-arguments.js";
import { McpToolError } from "./tool-definition.js";

const WRITE_FILE: McpCheckableTool = {
  name: "workspace_write_file",
  inputSchema: {
    workspaceId: z.string().optional(),
    path: z.string(),
    content: z.string(),
  },
};

function catchToolError(fn: () => unknown): McpToolError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(McpToolError);
    return error as McpToolError;
  }
  throw new Error("expected McpToolError");
}

describe("prepareCheckedMcpToolArguments", () => {
  it("refuses an undeclared parameter and suggests the nearest declared name", () => {
    const error = catchToolError(() =>
      prepareCheckedMcpToolArguments(WRITE_FILE, {
        workspace: "69780ccc-348e-49f4-8e66-7ed5ec5c8c71",
        path: "memories/div-example-ui/memory/inbox/note.md",
        content: "hello",
      }),
    );
    expect(error.code).toBe("invalid_argument");
    expect(error.message).toContain(
      "`workspace` is not a parameter of workspace_write_file; did you mean `workspaceId`?",
    );
    expect(error.message).toContain("The call did not run.");
  });

  it("canonicalizes another spelling of a declared parameter", () => {
    const checked = prepareCheckedMcpToolArguments(WRITE_FILE, {
      workspace_id: "69780ccc-348e-49f4-8e66-7ed5ec5c8c71",
      path: "note.md",
      content: "hello",
    });
    expect(checked).toEqual({
      workspaceId: "69780ccc-348e-49f4-8e66-7ed5ec5c8c71",
      path: "note.md",
      content: "hello",
    });
  });

  it("refuses the alternative spelling when the declared name is also present", () => {
    const error = catchToolError(() =>
      prepareCheckedMcpToolArguments(WRITE_FILE, {
        workspaceId: "ws-1",
        workspace_id: "ws-2",
        path: "note.md",
        content: "hello",
      }),
    );
    expect(error.code).toBe("invalid_argument");
    expect(error.message).toContain(
      "`workspace_id` is not a parameter of workspace_write_file; did you mean `workspaceId`?",
    );
  });

  it("lists declared parameters for an unrelated unknown key and says so when a tool takes none", () => {
    const unrelated = catchToolError(() =>
      prepareCheckedMcpToolArguments(WRITE_FILE, { path: "note.md", content: "hello", bogus: true }),
    );
    expect(unrelated.message).toContain("`bogus` is not a parameter of workspace_write_file.");
    expect(unrelated.message).toContain("workspace_write_file takes: workspaceId, path, content.");

    const emptyTool: McpCheckableTool = { name: "workspace_list", inputSchema: {} };
    const none = catchToolError(() => prepareCheckedMcpToolArguments(emptyTool, { all: true }));
    expect(none.message).toContain("`all` is not a parameter of workspace_list.");
    expect(none.message).toContain("workspace_list takes no parameters.");
    expect(prepareCheckedMcpToolArguments(emptyTool, undefined)).toEqual({});
  });

  it("reports both unknown parameters and schema errors together", () => {
    const error = catchToolError(() =>
      prepareCheckedMcpToolArguments(WRITE_FILE, {
        workspace: "69780ccc-348e-49f4-8e66-7ed5ec5c8c71",
        path: "note.md",
      }),
    );
    expect(error.code).toBe("invalid_argument");
    expect(error.message).toContain(
      "`workspace` is not a parameter of workspace_write_file; did you mean `workspaceId`?",
    );
    expect(error.message).toContain("Also: Invalid arguments for workspace_write_file:");
  });

  it("runs the tool's own prepareArguments before checking unknown parameters", () => {
    const aliased: McpCheckableTool = {
      name: "journal",
      inputSchema: { division: z.string().optional() },
      prepareArguments: (args) => readOldParameterNames(args, { team: "division" }),
    };
    expect(prepareCheckedMcpToolArguments(aliased, { team: "arc-1" })).toEqual({ division: "arc-1" });

    const refusing: McpCheckableTool = {
      name: "workspace_read_file",
      inputSchema: { path: z.string() },
      prepareArguments: (args) => {
        if (args && typeof args === "object" && "startLine" in args) {
          throw toolArgumentRefusalError(
            "workspace_read_file",
            "`startLine` is not a parameter of workspace_read_file: it has no line range.",
          );
        }
        return args;
      },
    };
    const refusal = catchToolError(() => prepareCheckedMcpToolArguments(refusing, { path: "a.md", startLine: 1 }));
    expect(refusal.code).toBe("invalid_argument");
    expect(refusal.message).toBe("`startLine` is not a parameter of workspace_read_file: it has no line range.");
  });

  it("refuses non-object arguments and appends an optional schema error suffix", () => {
    const nonObject = catchToolError(() => prepareCheckedMcpToolArguments(WRITE_FILE, ["not", "an", "object"]));
    expect(nonObject.code).toBe("invalid_argument");
    expect(nonObject.message).toContain("expected an object");

    const missing = catchToolError(() =>
      prepareCheckedMcpToolArguments(
        WRITE_FILE,
        { path: "a.md" },
        { schemaErrorSuffix: 'tools_search with name "workspace_write_file" gives its arguments.' },
      ),
    );
    expect(missing.code).toBe("invalid_argument");
    expect(missing.message).toContain('tools_search with name "workspace_write_file" gives its arguments.');
  });
});
