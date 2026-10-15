import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The file browser's protection guard fails CLOSED.
 *
 * It resolves the caller's path before it matches the protection lists, and
 * the one throw it can read is `invalid_workspace_path`: a path that leaves
 * the root, which the operation then refuses in its own words. It used to
 * answer "not protected" for ANY throw, so a guard that could not look let the
 * delete, rename, move or copy run on whatever the files layer made of the
 * path. Here the guard's resolver is made to fail on an ordinary entry the
 * operation itself would reach perfectly well, which is the case that matters:
 * the entry must survive.
 */

const fault = vi.hoisted(() => ({ error: null as Error | null }));

vi.mock("../../workspaces/files.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../workspaces/files.js")>();
  return {
    ...actual,
    workspaceRelativeTarget: (...args: Parameters<typeof actual.workspaceRelativeTarget>) => {
      if (fault.error) {
        throw fault.error;
      }
      return actual.workspaceRelativeTarget(...args);
    },
  };
});

const { closePlayerOneDb, setPlayerOneDbPathForTests } = await import("../../player-one-db/database.js");
const { closeOrchestrationDb, setOrchestrationDbPathForTests } =
  await import("../../player-one-db/orchestration-store.js");
const { workspaceHandlers } = await import("./workspace.js");

type Responded = [ok: boolean, payload?: unknown, error?: unknown];

let directory: string;
let previousBase: string | undefined;

async function call(method: keyof typeof workspaceHandlers, params: Record<string, unknown>): Promise<Responded> {
  const seen: Responded[] = [];
  const handler = workspaceHandlers[method] as (opts: {
    params: Record<string, unknown>;
    respond: (...args: Responded) => void;
  }) => Promise<void> | void;
  await handler({ params, respond: (...args: Responded) => seen.push(args) });
  expect(seen).toHaveLength(1);
  return seen[0];
}

async function workspace(name: string): Promise<{ id: string; localPath: string }> {
  const [success, payload] = await call("workspace.create", { name });
  expect(success).toBe(true);
  return payload as { id: string; localPath: string };
}

beforeEach(() => {
  fault.error = null;
  directory = mkdtempSync(join(tmpdir(), "workspace-protection-fail-closed-"));
  setPlayerOneDbPathForTests(":memory:");
  setOrchestrationDbPathForTests(":memory:");
  previousBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspaces");
});

afterEach(() => {
  fault.error = null;
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  if (previousBase === undefined) {
    delete process.env.WORKSPACE_BASE_PATH;
  } else {
    process.env.WORKSPACE_BASE_PATH = previousBase;
  }
  rmSync(directory, { recursive: true, force: true });
});

describe("a protection check that cannot decide refuses", () => {
  it("keeps an ordinary entry the delete, rename, move and crossMove would otherwise have reached", async () => {
    const ws = await workspace("Guarded");
    const other = await workspace("Elsewhere");
    mkdirSync(join(ws.localPath, "docs"), { recursive: true });
    writeFileSync(join(ws.localPath, "docs", "a.md"), "hello\n");
    fault.error = new Error("protection lookup unavailable");

    const attempts: Array<[keyof typeof workspaceHandlers, Record<string, unknown>, string]> = [
      ["workspace.files.delete", { workspaceId: ws.id, path: "docs/a.md" }, "deleted"],
      ["workspace.files.rename", { workspaceId: ws.id, path: "docs/a.md", newName: "b.md" }, "renamed"],
      ["workspace.files.move", { workspaceId: ws.id, path: "docs/a.md", destPath: "" }, "moved"],
      [
        "workspace.files.crossMove",
        { sourceWorkspaceId: ws.id, sourcePath: "docs/a.md", destWorkspaceId: other.id, destPath: "" },
        "moved",
      ],
    ];
    for (const [method, params, verb] of attempts) {
      const [success, payload, error] = await call(method, params);
      expect(success, method).toBe(false);
      expect(payload, method).toBeUndefined();
      expect(error, method).toEqual({
        code: "protected_path",
        message: `Could not check whether that path is protected, so it was not ${verb}. Try again, and if this repeats, report it.`,
      });
    }

    expect(readdirSync(join(ws.localPath, "docs"))).toEqual(["a.md"]);
    expect(existsSync(join(other.localPath, "a.md"))).toBe(false);
  });

  it("refuses a copy whose source it cannot place", async () => {
    const ws = await workspace("Guarded");
    const other = await workspace("Elsewhere");
    writeFileSync(join(ws.localPath, "a.md"), "hello\n");
    fault.error = new Error("protection lookup unavailable");

    const [success, , error] = await call("workspace.files.copy", {
      sourceWorkspaceId: ws.id,
      sourcePath: "a.md",
      destWorkspaceId: other.id,
      destPath: "",
    });

    expect(success).toBe(false);
    expect(error).toMatchObject({ code: "protected_path" });
    expect(existsSync(join(other.localPath, "a.md"))).toBe(false);
  });

  it("still hands a path that leaves the root to the operation, which refuses it in its own words", async () => {
    const ws = await workspace("Guarded");
    fault.error = new Error("invalid_workspace_path");

    const [success, payload, error] = await call("workspace.files.delete", { workspaceId: ws.id, path: "docs/a.md" });

    // The guard stood aside; the files layer, which resolves for itself, then
    // found nothing to delete. What matters is that the guard's answer was
    // the operation's, not a protection refusal.
    expect(success).toBe(false);
    expect(error).toBeUndefined();
    expect(payload).toMatchObject({ error: "workspace_error" });
  });
});
