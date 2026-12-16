import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { workspaceHandlers } from "../../runtime/src/gateway/server-methods/workspace.js";

/**
 * The workspace lifecycle RPCs, driven through the REAL handlers.
 *
 * The cases drive the runtime's own handler table, so every one runs the
 * function body the runtime serves, against real stores (`:memory:` for both
 * databases, a temp directory for the workspace base). Nothing here is a
 * double. Before the cutover these same cases drove the plugin's registrar;
 * only the import changed.
 *
 * Written before the cutover moves these into
 * `runtime/src/gateway/server-methods/`, so the move has something to be
 * behaviour-preserving against, and scoped by what the UI actually READS:
 * eighteen of the 39 methods have callers that await and discard, so those are
 * pinned through the side effect the caller depends on rather than through a
 * payload nothing reads. Coverage plan: TESTS.md section N.
 */
type Responded = [ok: boolean, payload?: unknown, error?: unknown];

let directory: string;
let previousBase: string | undefined;
const handlers = new Map<string, (opts: { params: Record<string, unknown>; respond: (...a: Responded) => void }) => Promise<void> | void>();

async function call(method: string, params: Record<string, unknown> = {}): Promise<Responded> {
  const handler = handlers.get(method);
  if (!handler) throw new Error(`no handler registered for ${method}`);
  const seen: Responded[] = [];
  await handler({ params, respond: (...args: Responded) => { seen.push(args); } });
  if (seen.length !== 1) throw new Error(`${method} responded ${seen.length} times`);
  return seen[0]!;
}

async function ok<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const [success, payload] = await call(method, params);
  if (!success) throw new Error(`${method} failed: ${JSON.stringify(payload)}`);
  return payload as T;
}

beforeEach(() => {
  handlers.clear();
  directory = mkdtempSync(join(tmpdir(), "workspace-rpc-crud-"));
  setPlayerOneDbPathForTests(":memory:");
  setDbPathForTests(":memory:");
  previousBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspaces");
  for (const [name, handler] of Object.entries(workspaceHandlers)) {
    handlers.set(name, handler as never);
  }
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  if (previousBase === undefined) delete process.env.WORKSPACE_BASE_PATH;
  else process.env.WORKSPACE_BASE_PATH = previousBase;
  rmSync(directory, { recursive: true, force: true });
});

describe("the workspace RPC surface", () => {
  it("is 39 core handlers: cloudDrive.connect for every drive, files.signUrl and signUrlAll, and no relay OAuth methods", () => {
    // The 39 the plugin advertised, less the relay's workspace.oauth.start and
    // workspace.oauth.status, with workspace.googleDrive.connect grown into
    // workspace.cloudDrive.connect for Google Drive, Dropbox, OneDrive and Box,
    // plus workspace.files.signUrl and workspace.files.signUrlAll for signed file links.
    expect(handlers.size).toBe(39);
    expect(handlers.has("workspace.cloudDrive.connect")).toBe(true);
    expect(handlers.has("workspace.files.signUrl")).toBe(true);
    expect(handlers.has("workspace.files.signUrlAll")).toBe(true);
    for (const retired of ["workspace.googleDrive.connect", "workspace.oauth.start", "workspace.oauth.status"]) {
      expect(handlers.has(retired)).toBe(false);
    }
  });
});

describe("workspace.create / list / get", () => {
  it("creates a workspace and answers with the id the UI keeps", async () => {
    const created = await ok<{ id: string; slug: string; name: string }>("workspace.create", {
      name: "Reports",
    });
    // `id` is the only field the three create call sites read.
    expect(created.id).toMatch(/[0-9a-f-]{36}/);
    expect(created.name).toBe("Reports");
  });

  it("lists every field the UI renders", async () => {
    await ok("workspace.create", { name: "Reports", description: "Quarterly" });
    const [listed] = await ok<Array<Record<string, unknown>>>("workspace.list", {});

    // The widest read of any method in the surface: a row the file browser,
    // the selector and the workspaces page all render from.
    for (const field of [
      "id", "name", "description", "kind", "localPath",
      "isDefault", "isManual", "isPinned", "updatedAt",
    ]) {
      expect(listed, `workspace.list dropped ${field}`).toHaveProperty(field);
    }
    // Declared on the wrapper's type and never read by the UI, so they are
    // pinned as PRESENT rather than as any particular value.
    expect(listed).toHaveProperty("slug");
    expect(listed).toHaveProperty("createdAt");
  });

  it("returns the workspace, its mounts and its protected paths", async () => {
    const { id } = await ok<{ id: string }>("workspace.create", { name: "Reports" });
    const got = await ok<{
      workspace: Record<string, unknown>;
      mounts: unknown[];
      protectedPaths: unknown;
      protectedExact: unknown;
    }>("workspace.get", { id });

    expect(got.workspace).toMatchObject({ id, name: "Reports" });
    expect(got.workspace).toHaveProperty("localPath");
    // This is the ONLY method the UI reads mounts from -- workspace.mount.list
    // has no caller at all -- so the key has to be here even when empty.
    expect(Array.isArray(got.mounts)).toBe(true);
    expect(got).toHaveProperty("protectedPaths");
    expect(got).toHaveProperty("protectedExact");
  });

  it("says not_found for an unknown workspace, in the payload", async () => {
    const [success, payload] = await call("workspace.get", { id: "no-such-workspace" });
    expect(success).toBe(false);
    // The refusal travels in the PAYLOAD for 66 of this module's 70 refusals.
    // The UI reads `payload?.message || res.error?.message`, so this is the
    // sentence an operator sees.
    expect(payload).toMatchObject({
      error: "not_found",
      message: "Workspace no-such-workspace not found.",
    });
  });

  it("takes `id`, not `workspaceId` -- and the wrong name looks like a missing workspace", async () => {
    const { id } = await ok<{ id: string }>("workspace.create", { name: "Reports" });
    const [success, payload] = await call("workspace.get", { workspaceId: id });

    // One surface, three names for "which workspace": the lifecycle methods
    // take `id`, everything scoped below them takes `workspaceId`, and the
    // cross-workspace file pair takes sourceWorkspaceId/destWorkspaceId. A
    // caller that assumes one name gets a not_found naming `undefined`, which
    // reads as a deleted workspace rather than a wrong parameter.
    expect(success).toBe(false);
    expect(payload).toMatchObject({ message: "Workspace undefined not found." });
  });
});

describe("workspace.getDefault / setDefault", () => {
  it("round trips, which is the only observable either one has", async () => {
    const { id } = await ok<{ id: string }>("workspace.create", { name: "Reports" });

    // Neither wrapper has a call site in the UI. They are pinned against each
    // other because nothing else in the product reads them, and the cutover
    // still has to carry them: deleting a live advertised method is a product
    // decision, not a lane's.
    const [before] = await call("workspace.getDefault", {});
    expect(before).toBe(false);

    await ok("workspace.setDefault", { id });
    const after = await ok<{ workspace: { id: string } }>("workspace.getDefault", {});
    expect(after.workspace.id).toBe(id);
  });
});

describe("the methods whose callers discard the answer", () => {
  it("workspace.pin flips isPinned in the re-list the caller does next", async () => {
    const { id } = await ok<{ id: string }>("workspace.create", { name: "Reports" });
    await ok("workspace.pin", { id, pinned: true });

    // The selector discards the pin result and re-lists, so the re-list IS the
    // contract rather than the payload.
    const [pinned] = await ok<Array<{ isPinned: boolean }>>("workspace.list", {});
    expect(pinned!.isPinned).toBe(true);

    await ok("workspace.pin", { id, pinned: false });
    const [unpinned] = await ok<Array<{ isPinned: boolean }>>("workspace.list", {});
    expect(unpinned!.isPinned).toBe(false);
  });

  it("workspace.touch answers {ok:true} and moves lastUsedAt", async () => {
    const { id } = await ok<{ id: string }>("workspace.create", { name: "Reports" });
    const [before] = await ok<Array<{ lastUsedAt: string | null }>>("workspace.list", {});

    expect(await ok("workspace.touch", { id })).toEqual({ ok: true });

    const [after] = await ok<Array<{ lastUsedAt: string | null }>>("workspace.list", {});
    expect(after!.lastUsedAt).not.toBe(before!.lastUsedAt);
    expect(after!.lastUsedAt).toBeTruthy();
  });

  it("workspace.delete removes it from the listing both callers re-read", async () => {
    const { id } = await ok<{ id: string }>("workspace.create", { name: "Reports" });
    await ok("workspace.create", { name: "Kept" });

    await ok("workspace.delete", { id });

    const listed = await ok<Array<{ name: string }>>("workspace.list", {});
    expect(listed.map((row) => row.name)).toEqual(["Kept"]);
  });
});
