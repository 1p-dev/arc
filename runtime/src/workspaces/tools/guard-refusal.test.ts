/**
 * The Workspace authority guards refuse; they do not fail.
 *
 * `.local/next-stage/mai-probe-int10.md`, abnormality 1: on 0.3.213
 * `workspace_write_file {"path":"engram/x.txt"}` answered
 * `{"status":"error","error":"protected_path","message":"\"engram/x.txt\" is
 * inside \"engram\", a protected structural tree of this Workspace, and cannot
 * be written. Memory files are Engram's to maintain; save a note with
 * save_memory instead."}` -- behind the full `⚠ **The tool call below failed.**
 * … call save_memory({ skill, lesson })` banner. The platform answering a
 * question it is entitled to answer no to, with the remedy in the same
 * sentence, and the agent told to distil the answer into a durable memory note
 * that would contradict it.
 *
 * `protected_path` was in neither `PLATFORM_REFUSAL_CODES` nor
 * `PLATFORM_FAULT_CODES`, because `workspaces/tools/shared.ts` was a producer
 * the vocabulary had never been told about -- the sixth such producer in five
 * rounds of this same defect.
 *
 * Every input here is produced by the shipped tool, driven against a real
 * workspace on disk, and read through the shipped boundary and both shipped
 * hook call shapes. The red control is the half that matters: a genuine
 * Workspace fault from the same tool must still be recorded as a failure, so
 * the fix cannot be "stop recording workspace errors".
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let workspaceRoot = "";
let accessRejection: Error | null = null;

vi.mock("../access.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireWorkspaceAccess: async (workspaceId: string) => {
    if (accessRejection) {
      throw accessRejection;
    }
    return {
      workspace: { id: workspaceId, localPath: workspaceRoot },
      access: { use: true, manage: true, scope: "owner" as const },
    };
  },
  requireWorkspaceFileAccess: async (workspaceId: string) => {
    if (accessRejection) {
      throw accessRejection;
    }
    return {
      workspace: { id: workspaceId, localPath: workspaceRoot },
      basePath: undefined,
      entitlement: "workspace" as const,
    };
  },
}));

const { detectToolFailure } = await import("../../agents/memory/turn-failures.js");
const { toToolDefinitions } = await import("../../agents/pi-tool-definition-adapter.js");
const { isToolResultError } = await import("../../agents/pi-tool-result-error.js");
const { createWorkspaceDeleteFileTool, createWorkspaceReadFileTool, createWorkspaceWriteFileTool } =
  await import("./files.js");
const { createWorkspaceGetTool, createWorkspaceUpdateTool } = await import("./workspace-crud.js");

const WORKSPACE_ID = "3d2b6f10-4c5e-4c0a-9a41-2f7b8e6d1a30";

type AnyTool = Parameters<typeof toToolDefinitions>[0][number];
type ToolResult = Awaited<ReturnType<ReturnType<typeof toToolDefinitions>[number]["execute"]>>;

/** The shipped tool, through the shipped boundary. */
async function callThroughBoundary(tool: unknown, params: Record<string, unknown>): Promise<ToolResult> {
  const [definition] = toToolDefinitions([tool as AnyTool]);
  if (!definition) {
    throw new Error("missing tool definition");
  }
  return await definition.execute(
    "call-1",
    { workspaceId: WORKSPACE_ID, ...params },
    undefined,
    undefined,
    {} as never,
  );
}

/** `sessions/assistant-images-hooks.ts:271` -- the banner. */
function bannerInput(toolName: string, result: ToolResult) {
  return {
    toolName,
    isError: isToolResultError(result),
    result: (result as { content?: unknown }).content,
    details: (result as { details?: unknown }).details,
  };
}

/** `sessions/llm-capture-hooks.ts:87` -- the failure store, a different shape. */
function failureStoreInput(toolName: string, result: ToolResult) {
  const details = (result as { details?: { message?: unknown } }).details;
  return {
    toolName,
    error: typeof details?.message === "string" ? details.message : undefined,
    result,
    details,
  };
}

function payload(result: ToolResult): Record<string, unknown> {
  const [block] = (result as { content: Array<{ text: string }> }).content;
  return JSON.parse(block?.text ?? "{}") as Record<string, unknown>;
}

function detailsOf(result: ToolResult): Record<string, unknown> {
  return (result as { details?: Record<string, unknown> }).details ?? {};
}

beforeEach(() => {
  accessRejection = null;
  workspaceRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-guard-refusal-")));
  fs.mkdirSync(path.join(workspaceRoot, "engram"));
});

afterEach(() => {
  fs.rmSync(workspaceRoot, { recursive: true, force: true });
});

describe("a Workspace guard refusal is not a turn failure", () => {
  it("marks the protected-path refusal the shipped write tool produces", async () => {
    const result = await callThroughBoundary(createWorkspaceWriteFileTool({}), {
      path: "engram/x.txt",
      content: "planted\n",
    });

    // The sentence the probe read, unchanged: the fix is the classification.
    expect(payload(result).error).toBe("protected_path");
    expect(String(payload(result).message)).toContain('"engram/x.txt" is inside "engram"');
    expect(fs.existsSync(path.join(workspaceRoot, "engram", "x.txt"))).toBe(false);

    // The mark, and both readers that decide the banner and the tracker.
    expect(detailsOf(result).refusal).toBe(true);
    expect(detectToolFailure(bannerInput("workspace_write_file", result))?.exploratory).toBe(true);
    expect(detectToolFailure(failureStoreInput("workspace_write_file", result))?.exploratory).toBe(true);
  });

  it("marks the confirmation the recursive delete requires", async () => {
    fs.mkdirSync(path.join(workspaceRoot, "scratch"));

    const result = await callThroughBoundary(createWorkspaceDeleteFileTool({}), {
      path: "scratch",
      recursive: true,
    });

    expect(payload(result).error).toBe("workspace_delete_confirm_required");
    expect(detailsOf(result).refusal).toBe(true);
    expect(detectToolFailure(bannerInput("workspace_delete_file", result))?.exploratory).toBe(true);
  });

  it("marks a missing-workspace access refusal as a refusal naming the id, not a subsystem fault", async () => {
    const mistypedId = "69780ccc-348e-49f4-8e66-7ed5ec5c71";
    accessRejection = new Error(
      `workspace_not_found_or_inaccessible: No workspace '${mistypedId}' you can reach; check the id. Workspaces you can reach: Main (${WORKSPACE_ID}).`,
    );

    const result = await callThroughBoundary(createWorkspaceWriteFileTool({}), {
      workspaceId: mistypedId,
      path: "memory/inbox/note.md",
      content: "hello\n",
    });

    expect(payload(result).error).toBe("workspace_not_found_or_inaccessible");
    expect(String(payload(result).message)).toBe(
      `No workspace '${mistypedId}' you can reach; check the id. Workspaces you can reach: Main (${WORKSPACE_ID}).`,
    );
    expect(detailsOf(result).refusal).toBe(true);
    expect(detectToolFailure(bannerInput("workspace_write_file", result))?.exploratory).toBe(true);
    expect(detectToolFailure(failureStoreInput("workspace_write_file", result))?.exploratory).toBe(true);
  });

  it("marks access refusals as refusals across file and workspace CRUD tools", async () => {
    accessRejection = new Error(
      "workspace_in_another_project: 'Hidden' belongs to project Other; this chat is in project Current",
    );

    const readResult = await callThroughBoundary(createWorkspaceReadFileTool({}), {
      path: "secret.txt",
    });
    expect(payload(readResult).error).toBe("workspace_in_another_project");
    expect(String(payload(readResult).message)).toBe(
      "'Hidden' belongs to project Other; this chat is in project Current",
    );
    expect(detailsOf(readResult).refusal).toBe(true);
    expect(detectToolFailure(bannerInput("workspace_read_file", readResult))?.exploratory).toBe(true);
    expect(detectToolFailure(failureStoreInput("workspace_read_file", readResult))?.exploratory).toBe(true);

    const getResult = await callThroughBoundary(createWorkspaceGetTool({}), {});
    expect(payload(getResult).error).toBe("workspace_in_another_project");
    expect(detailsOf(getResult).refusal).toBe(true);
    expect(detectToolFailure(bannerInput("workspace_get", getResult))?.exploratory).toBe(true);

    accessRejection = new Error("workspace_manage_access_required");
    const updateResult = await callThroughBoundary(createWorkspaceUpdateTool({}), {
      name: "Renamed",
    });
    expect(payload(updateResult).error).toBe("workspace_manage_access_required");
    expect(detailsOf(updateResult).refusal).toBe(true);
    expect(detectToolFailure(bannerInput("workspace_update", updateResult))?.exploratory).toBe(true);
  });
});

describe("red control: a genuine Workspace fault is still a failure", () => {
  it("records the read fault the same tool produces for a missing file", async () => {
    // Same tool family, same boundary, no guard involved: the file is not there
    // and the subsystem says so. If this went exploratory the fix would have
    // silenced real failures rather than classified refusals.
    const result = await callThroughBoundary(createWorkspaceDeleteFileTool({}), {
      path: "no-such-file.txt",
    });

    expect(payload(result).error).toBe("workspace_delete_file_failed");
    expect(detailsOf(result).refusal).toBeUndefined();
    expect(detectToolFailure(bannerInput("workspace_delete_file", result))?.exploratory).toBe(false);
    expect(detectToolFailure(failureStoreInput("workspace_delete_file", result))?.exploratory).toBe(false);
  });
});
