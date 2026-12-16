import { describe, expect, it } from "vitest";
import {
  prepareCheckedToolArguments,
  TOOL_ARGUMENT_REFUSAL_CODE,
  ToolArgumentRefusalError,
} from "../../agents/tools/tool-arguments.js";
import { createWorkspaceReadFileTool } from "./files.js";
import { refuseReadFileRange } from "./read-file-arguments.js";

// Protocol test 5b: two agents called workspace_read_file with `lines`, which the tool does not
// take (it returns the whole file), and the refusal only listed the parameters it takes.
function refusalOf(call: () => unknown): ToolArgumentRefusalError {
  try {
    call();
  } catch (error) {
    expect(error).toBeInstanceOf(ToolArgumentRefusalError);
    return error as ToolArgumentRefusalError;
  }
  throw new Error("the call was not refused");
}

describe("workspace_read_file and a line range", () => {
  it("refuses `lines` as the coded argument refusal, saying there is no range and where a section is found", () => {
    const refusal = refusalOf(() =>
      prepareCheckedToolArguments(createWorkspaceReadFileTool(), { path: "festival-pack-2/status.md", lines: "1-40" }),
    );

    expect(refusal.envelope).toMatchObject({
      status: "error",
      tool: "workspace_read_file",
      error: TOOL_ARGUMENT_REFUSAL_CODE,
    });
    expect(refusal.envelope.message).toContain("`lines` is not a parameter of workspace_read_file");
    expect(refusal.envelope.message).toContain("no line range and returns the whole file");
    // The two confirm fields are its parameters too (A-1126-37), named like any other.
    expect(refusal.envelope.message).toContain("It takes: workspaceId, memorySpace, basePath, path, confirm, reason.");
    expect(refusal.envelope.message).toContain("workspace_search");
  });

  it("names every one of its range spellings the call sent", () => {
    const refusal = refusalOf(() => refuseReadFileRange({ path: "a.md", offset: 100, limit: 50 }));

    expect(refusal.envelope.message).toContain("`offset`, `limit` are not parameters of workspace_read_file");
  });

  it("leaves a call with no range alone, the same object back", () => {
    const args = { path: "a.md", basePath: "jobs/1" };

    expect(refuseReadFileRange(args)).toBe(args);
    expect(prepareCheckedToolArguments(createWorkspaceReadFileTool(), args)).toEqual(args);
    expect(refuseReadFileRange("not an object")).toBe("not an object");
    expect(refuseReadFileRange(null)).toBeNull();
  });

  it("still refuses a parameter that is no range by the generic check, naming what the tool takes", () => {
    const refusal = refusalOf(() =>
      prepareCheckedToolArguments(createWorkspaceReadFileTool(), { path: "a.md", encoding: "utf8" }),
    );

    expect(refusal.envelope.message).toContain("`encoding` is not a parameter of workspace_read_file.");
    expect(refusal.envelope.message).not.toContain("line range");
  });
});
