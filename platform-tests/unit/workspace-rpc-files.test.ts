import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { workspaceHandlers } from "../../runtime/src/gateway/server-methods/workspace.js";

/**
 * The workspace file-browser methods, driven through the runtime's own handler
 * table against real stores. Companion to workspace-rpc-crud.test.ts; coverage plan in
 * TESTS.md section N.
 *
 * Two things these pin that a payload-shape test would miss:
 *
 *  - the REFUSAL SHAPES. This module answers refusals two different ways --
 *    66 put `{error, message}` in the payload, and 4 (the protected-path
 *    guards) use the frame's error argument as `{code, message}`. The UI reads
 *    `payload?.message || res.error?.message`, so both reach the operator
 *    today, and NEITHER is unified here: a move is not the commit that changes
 *    a wire shape.
 *  - Engram's agent workspace refuses all SEVEN file mutations, and crossMove
 *    checks both ends.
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

async function makeWorkspace(name: string): Promise<{ id: string; localPath: string }> {
  return await ok<{ id: string; localPath: string }>("workspace.create", { name });
}

beforeEach(() => {
  handlers.clear();
  directory = mkdtempSync(join(tmpdir(), "workspace-rpc-files-"));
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

describe("reading a workspace's files", () => {
  it("lists every entry field the browser renders, for a file and a directory", async () => {
    const ws = await makeWorkspace("Reports");
    mkdirSync(join(ws.localPath, "docs"), { recursive: true });
    writeFileSync(join(ws.localPath, "docs", "a.md"), "hello\n");
    writeFileSync(join(ws.localPath, "top.txt"), "top\n");

    const listed = await ok<{ entries: Array<Record<string, unknown>> }>("workspace.files.list", {
      workspaceId: ws.id,
      path: "",
    });
    const byName = new Map(listed.entries.map((entry) => [entry.name as string, entry]));

    expect(byName.get("top.txt")).toMatchObject({ path: "top.txt", kind: "file" });
    expect(byName.get("top.txt")).toHaveProperty("size");
    expect(byName.get("top.txt")).toHaveProperty("modifiedAt");
    // childCount is what the browser shows beside a folder.
    expect(byName.get("docs")).toMatchObject({ kind: "directory", childCount: 1 });
  });

  it("searches content and names, returning the two fields the UI shows", async () => {
    const ws = await makeWorkspace("Reports");
    writeFileSync(join(ws.localPath, "notes.md"), "the needle is here\n");
    writeFileSync(join(ws.localPath, "needle-by-name.txt"), "nothing\n");

    const found = await ok<{ hits: Array<{ path: string; snippet: string }> }>(
      "workspace.files.search",
      { workspaceId: ws.id, query: "needle" },
    );
    const paths = found.hits.map((hit) => hit.path);
    expect(paths).toContain("notes.md");
    expect(paths).toContain("needle-by-name.txt");
    expect(found.hits.find((hit) => hit.path === "notes.md")?.snippet).toContain("needle");
  });

  it("downloads a file as base64 with the name and mime the UI needs", async () => {
    const ws = await makeWorkspace("Reports");
    writeFileSync(join(ws.localPath, "a.md"), "hello\n");

    const got = await ok<{ contentBase64: string; mimeType: string; fileName: string }>(
      "workspace.files.download",
      { workspaceId: ws.id, path: "a.md" },
    );
    expect(got.fileName).toBe("a.md");
    expect(got.mimeType).toBe("text/markdown");
    // The bytes must survive the round trip: this is what the browser saves.
    expect(Buffer.from(got.contentBase64, "base64").toString("utf8")).toBe("hello\n");
  });

  it("summarises a directory before the UI offers to download it", async () => {
    const ws = await makeWorkspace("Reports");
    mkdirSync(join(ws.localPath, "docs"), { recursive: true });
    writeFileSync(join(ws.localPath, "docs", "a.md"), "hello\n");

    const summary = await ok<{
      fileCount: number; dirCount: number; totalBytes: number;
      truncated: boolean; sample: Array<{ path: string; size: number }>;
    }>("workspace.files.dirSummary", { workspaceId: ws.id, path: "docs" });

    expect(summary).toMatchObject({ fileCount: 1, dirCount: 0, totalBytes: 6, truncated: false });
    expect(summary.sample[0]).toMatchObject({ path: "a.md", size: 6 });
  });

  it("downloads a directory as a named archive", async () => {
    const ws = await makeWorkspace("Reports");
    mkdirSync(join(ws.localPath, "docs"), { recursive: true });
    writeFileSync(join(ws.localPath, "docs", "a.md"), "hello\n");

    const got = await ok<{ contentBase64: string; fileName: string }>(
      "workspace.files.downloadDir",
      { workspaceId: ws.id, path: "docs" },
    );
    expect(got.fileName).toContain("docs");
    expect(Buffer.from(got.contentBase64, "base64").byteLength).toBeGreaterThan(0);
  });

  it("refuses an unknown workspace with the payload-form not_found", async () => {
    const [success, payload] = await call("workspace.files.list", {
      workspaceId: "no-such",
      path: "",
    });
    expect(success).toBe(false);
    expect(payload).toMatchObject({ error: "not_found", message: "Workspace no-such not found." });
  });
});

describe("mutating a workspace's files", () => {
  it("uploads bytes and reports the modifiedAt notes-api reads", async () => {
    const ws = await makeWorkspace("Reports");
    const uploaded = await ok<{ modifiedAt?: string }>("workspace.files.upload", {
      workspaceId: ws.id,
      path: "note.md",
      contentBase64: Buffer.from("written\n").toString("base64"),
    });
    expect(readFileSync(join(ws.localPath, "note.md"), "utf8")).toBe("written\n");
    expect(uploaded).toHaveProperty("modifiedAt");
  });

  it("makes a directory the next listing shows", async () => {
    const ws = await makeWorkspace("Reports");
    await ok("workspace.files.mkdir", { workspaceId: ws.id, path: "fresh" });
    const listed = await ok<{ entries: Array<{ name: string; kind: string }> }>(
      "workspace.files.list", { workspaceId: ws.id, path: "" },
    );
    expect(listed.entries).toContainEqual(expect.objectContaining({ name: "fresh", kind: "directory" }));
  });

  it("renames, moves and deletes, each observable in the listing the caller re-reads", async () => {
    const ws = await makeWorkspace("Reports");
    mkdirSync(join(ws.localPath, "docs"), { recursive: true });
    writeFileSync(join(ws.localPath, "a.md"), "hello\n");

    expect(await ok("workspace.files.rename", { workspaceId: ws.id, path: "a.md", newName: "b.md" }))
      .toMatchObject({ path: "b.md" });
    // destPath is the destination DIRECTORY, not the destination file path:
    // the basename comes along. Passing "docs/b.md" here asks for
    // docs/b.md/b.md and fails with ENOENT.
    await ok("workspace.files.move", { workspaceId: ws.id, path: "b.md", destPath: "docs" });
    const inDocs = await ok<{ entries: Array<{ name: string }> }>("workspace.files.list", {
      workspaceId: ws.id, path: "docs",
    });
    expect(inDocs.entries.map((entry) => entry.name)).toEqual(["b.md"]);

    expect(await ok("workspace.files.delete", { workspaceId: ws.id, path: "docs/b.md" }))
      .toMatchObject({ deleted: true });
    const after = await ok<{ entries: unknown[] }>("workspace.files.list", {
      workspaceId: ws.id, path: "docs",
    });
    expect(after.entries).toEqual([]);
  });

  it("copies across workspaces leaving both, and crossMove leaving only the destination", async () => {
    const source = await makeWorkspace("Source");
    const dest = await makeWorkspace("Dest");
    writeFileSync(join(source.localPath, "copy-me.md"), "one\n");
    writeFileSync(join(source.localPath, "move-me.md"), "two\n");

    await ok("workspace.files.copy", {
      sourceWorkspaceId: source.id, sourcePath: "copy-me.md",
      destWorkspaceId: dest.id, destPath: "copy-me.md",
    });
    await ok("workspace.files.crossMove", {
      sourceWorkspaceId: source.id, sourcePath: "move-me.md",
      destWorkspaceId: dest.id, destPath: "move-me.md",
    });

    const left = await ok<{ entries: Array<{ name: string }> }>("workspace.files.list", {
      workspaceId: source.id, path: "",
    });
    const arrived = await ok<{ entries: Array<{ name: string }> }>("workspace.files.list", {
      workspaceId: dest.id, path: "",
    });
    expect(left.entries.map((e) => e.name)).toEqual(["copy-me.md"]);
    expect(arrived.entries.map((e) => e.name).sort()).toEqual(["copy-me.md", "move-me.md"]);
  });
});

describe("a failed read does not name the host path", () => {
  // The census found these two: both functions resolve a path and stat it
  // themselves, both refuse a bad one WITHOUT echoing it a few lines above
  // ("Path is outside workspace root.", "Path is not a directory."), and then
  // the catch rendered `workspaceErrorMessage(error)`, whose default is
  // `error.message`. For a failed `fs.stat` that is
  // `ENOENT: no such file or directory, stat '<absolute host path>'`.
  //
  // The fixture is the leak itself: a subpath inside the root that does not
  // exist reaches `fs.stat` and throws with the resolved path in the message.
  it.each(["workspace.files.dirSummary", "workspace.files.downloadDir"])(
    "%s answers a sentence, not the ENOENT",
    async (method) => {
      const ws = await makeWorkspace("Leak fixture");

      const [success, payload] = await call(method, {
        workspaceId: ws.id,
        path: "no/such/folder",
      });

      expect(success).toBe(false);
      expect(payload).toEqual({
        error: "workspace_error",
        message: "The folder could not be read.",
      });
      // The assertions that matter: no host path, no errno, anywhere in it.
      const rendered = JSON.stringify(payload);
      expect(rendered).not.toContain(ws.localPath);
      expect(rendered).not.toMatch(/ENOENT|ENOTDIR|EACCES/);
    },
  );
});

describe("moving into a folder that does not exist yet", () => {
  // The browser made the folder first, so the RPC never did, and an agent's
  // move (`workspace_move_file`) and `workspace.files.copy` both create it.
  it("workspace.files.move makes the missing folders, as copy does", async () => {
    const ws = await makeWorkspace("Move target");
    writeFileSync(join(ws.localPath, "a.md"), "hello\n");

    expect(await ok("workspace.files.move", { workspaceId: ws.id, path: "a.md", destPath: "new/deeper" }))
      .toMatchObject({ path: "new/deeper/a.md" });

    expect(existsSync(join(ws.localPath, "a.md"))).toBe(false);
    expect(readFileSync(join(ws.localPath, "new", "deeper", "a.md"), "utf8")).toBe("hello\n");
  });

  it("a move that fails on the filesystem answers a workspace-relative sentence, never the host path", async () => {
    const ws = await makeWorkspace("Move failure");
    writeFileSync(join(ws.localPath, "a.md"), "hello\n");
    writeFileSync(join(ws.localPath, "file.md"), "a file, not a folder\n");

    // A parent that is a file: the filesystem refuses, and its message carries the absolute path.
    const [success, payload] = await call("workspace.files.move", {
      workspaceId: ws.id, path: "a.md", destPath: "file.md/inside",
    });

    expect(success).toBe(false);
    const rendered = JSON.stringify(payload);
    expect(rendered).not.toContain(directory);
    expect(rendered).not.toContain(ws.localPath);
    expect(existsSync(join(ws.localPath, "a.md"))).toBe(true);
  });
});

describe("the two refusal shapes, both kept as they are", () => {
  it("a protected path refuses through the frame's error argument, not the payload", async () => {
    // Protection is a property of the WORKSPACE, not of the filename: a plain
    // named workspace has no protected paths at all, an agent's workspace
    // protects its identity files, and the default workspace protects `jobs`.
    // So this needs an agent workspace -- and a non-Engram one, or the Engram
    // guard answers first and in the other shape.
    const ws = await makeWorkspace("Ordinary agent space");
    getDb().prepare("UPDATE workspaces SET agentId = 'worker-a' WHERE id = ?").run(ws.id);
    writeFileSync(join(ws.localPath, "AGENTS.md"), "structure\n");

    const [success, payload, error] = await call("workspace.files.delete", {
      workspaceId: ws.id,
      path: "AGENTS.md",
    });
    expect(success).toBe(false);
    // Four of this module's seventy refusals look like this. The UI reads
    // `payload?.message || res.error?.message`, so it surfaces -- but a caller
    // that only read the payload would see nothing at all.
    expect(payload).toBeUndefined();
    expect(error).toMatchObject({
      code: "protected_path",
      message: '"AGENTS.md" is protected and cannot be deleted.',
    });
  });

  it("a plain named workspace protects AGENTS.md too, and an ordinary file is the control", async () => {
    const ws = await makeWorkspace("Reports");
    writeFileSync(join(ws.localPath, "AGENTS.md"), "structure\n");
    writeFileSync(join(ws.localPath, "notes.md"), "ordinary\n");
    // Since a64f524c6 AGENTS.md is structural in every workspace kind (the
    // 0.3.198 shakedown deleted a project workspace's through this route);
    // the control is a file with no such standing.
    const [refused, , error] = await call("workspace.files.delete", { workspaceId: ws.id, path: "AGENTS.md" });
    expect(refused).toBe(false);
    expect(error).toMatchObject({ code: "protected_path" });
    expect(await ok("workspace.files.delete", { workspaceId: ws.id, path: "notes.md" })).toMatchObject({ deleted: true });
  });

  it("everything else refuses through the payload", async () => {
    const [, payload, error] = await call("workspace.files.download", {
      workspaceId: "no-such",
      path: "a.md",
    });
    expect(error).toBeUndefined();
    expect(payload).toMatchObject({ error: "not_found" });
  });
});

describe("Engram's agent workspace is fixed", () => {
  async function engramWorkspace(): Promise<{ id: string; localPath: string }> {
    const ws = await makeWorkspace("Engram space");
    getDb().prepare("UPDATE workspaces SET agentId = 'engram' WHERE id = ?").run(ws.id);
    return ws;
  }

  it("refuses all seven file mutations", async () => {
    const ws = await engramWorkspace();
    writeFileSync(join(ws.localPath, "a.md"), "hello\n");
    const other = await makeWorkspace("Ordinary");

    const attempts: Array<[string, Record<string, unknown>]> = [
      ["workspace.files.upload", { workspaceId: ws.id, path: "n.md", contentBase64: "eA==" }],
      ["workspace.files.mkdir", { workspaceId: ws.id, path: "fresh" }],
      ["workspace.files.delete", { workspaceId: ws.id, path: "a.md" }],
      ["workspace.files.rename", { workspaceId: ws.id, path: "a.md", newName: "b.md" }],
      ["workspace.files.move", { workspaceId: ws.id, path: "a.md", destPath: "x/a.md" }],
      ["workspace.files.copy", {
        sourceWorkspaceId: other.id, sourcePath: "any.md",
        destWorkspaceId: ws.id, destPath: "any.md",
      }],
      ["workspace.files.crossMove", {
        sourceWorkspaceId: other.id, sourcePath: "any.md",
        destWorkspaceId: ws.id, destPath: "any.md",
      }],
    ];

    for (const [method, params] of attempts) {
      const [success, payload] = await call(method, params);
      expect(success, `${method} did not refuse`).toBe(false);
      expect(payload, `${method} refused for the wrong reason`).toMatchObject({
        error: "protected_system_agent",
      });
    }
    // The file is still there: the refusals ran before any write.
    expect(readFileSync(join(ws.localPath, "a.md"), "utf8")).toBe("hello\n");
  });

  it("checks BOTH ends of a crossMove, not just the destination", async () => {
    const ws = await engramWorkspace();
    writeFileSync(join(ws.localPath, "a.md"), "hello\n");
    const dest = await makeWorkspace("Ordinary");

    // Engram as the SOURCE. Guarding only the destination would let its files
    // be moved out of it, which is the same loss by another route.
    const [success, payload] = await call("workspace.files.crossMove", {
      sourceWorkspaceId: ws.id, sourcePath: "a.md",
      destWorkspaceId: dest.id, destPath: "a.md",
    });
    expect(success).toBe(false);
    expect(payload).toMatchObject({ error: "protected_system_agent" });
    expect(readFileSync(join(ws.localPath, "a.md"), "utf8")).toBe("hello\n");
  });

  it("lets an ordinary workspace do all of it -- the control", async () => {
    const ws = await makeWorkspace("Ordinary");
    writeFileSync(join(ws.localPath, "a.md"), "hello\n");
    await ok("workspace.files.rename", { workspaceId: ws.id, path: "a.md", newName: "b.md" });
    await ok("workspace.files.delete", { workspaceId: ws.id, path: "b.md" });
  });
});

describe("a destructive call is guarded on the entry it touches, not on the string it was sent", () => {
  // The guard used to match the raw string, so `x/../AGENTS.md` was "not
  // protected" until deleteWorkspacePath resolved it and removed it, and `x/..`
  // named the Workspace root itself, which fs.rm then removed recursively. The
  // same reading made `engram/../docs/c.md` look protected when it is not.
  async function seeded(): Promise<{ id: string; localPath: string }> {
    const ws = await makeWorkspace("Guarded");
    writeFileSync(join(ws.localPath, "AGENTS.md"), "structure\n");
    mkdirSync(join(ws.localPath, "engram", "inbox"), { recursive: true });
    writeFileSync(join(ws.localPath, "engram", "inbox", "note.md"), "memory\n");
    mkdirSync(join(ws.localPath, "docs"), { recursive: true });
    writeFileSync(join(ws.localPath, "docs", "a.md"), "hello\n");
    return ws;
  }

  function expectIntact(ws: { localPath: string }): void {
    expect(readFileSync(join(ws.localPath, "AGENTS.md"), "utf8")).toBe("structure\n");
    expect(readFileSync(join(ws.localPath, "engram", "inbox", "note.md"), "utf8")).toBe("memory\n");
    expect(readFileSync(join(ws.localPath, "docs", "a.md"), "utf8")).toBe("hello\n");
  }

  it.each([
    ["x/../AGENTS.md", "AGENTS.md"],
    ["./docs/../AGENTS.md", "AGENTS.md"],
    ["docs//../AGENTS.md", "AGENTS.md"],
    ["AGENTS.md/.", "AGENTS.md"],
    ["x/../engram", "engram"],
    ["x/../engram/inbox/note.md", "engram/inbox/note.md"], // identity-scan-ok: synthetic protected workspace path test
    ["x/../Engram/", "Engram"],
  ])("delete refuses %s as the protected entry it names", async (spelling, resolved) => {
    const ws = await seeded();

    const [success, payload, error] = await call("workspace.files.delete", { workspaceId: ws.id, path: spelling });

    expect(success).toBe(false);
    expect(payload).toBeUndefined();
    expect(error).toEqual({ code: "protected_path", message: `"${resolved}" is protected and cannot be deleted.` });
    expectIntact(ws);
  });

  it.each(["", ".", "./", "x/..", "docs/.."])("delete refuses the Workspace root spelt %j", async (spelling) => {
    const ws = await seeded();

    const [success, , error] = await call("workspace.files.delete", { workspaceId: ws.id, path: spelling });

    expect(success).toBe(false);
    expect(error).toEqual({
      code: "protected_path",
      message: "The Workspace root itself cannot be deleted. Name a path inside it.",
    });
    expectIntact(ws);
  });

  it("rename, move and crossMove read the same name", async () => {
    const ws = await seeded();
    const other = await makeWorkspace("Elsewhere");
    const attempts: Array<[string, Record<string, unknown>]> = [
      ["workspace.files.rename", { workspaceId: ws.id, path: "x/../AGENTS.md", newName: "old.md" }],
      ["workspace.files.rename", { workspaceId: ws.id, path: "docs/../engram", newName: "gone" }],
      ["workspace.files.move", { workspaceId: ws.id, path: "x/../AGENTS.md", destPath: "docs" }],
      ["workspace.files.move", { workspaceId: ws.id, path: "./x/../engram/", destPath: "docs" }],
      ["workspace.files.crossMove", {
        sourceWorkspaceId: ws.id, sourcePath: "x/../AGENTS.md", destWorkspaceId: other.id, destPath: "",
      }],
      // The root of one workspace carried, whole, into another.
      ["workspace.files.crossMove", {
        sourceWorkspaceId: ws.id, sourcePath: "x/..", destWorkspaceId: other.id, destPath: "",
      }],
    ];

    for (const [method, params] of attempts) {
      const [success, , error] = await call(method, params);
      expect(success, `${method} ${JSON.stringify(params)}`).toBe(false);
      expect(error, `${method} ${JSON.stringify(params)}`).toMatchObject({ code: "protected_path" });
    }
    expectIntact(ws);
    expect(existsSync(join(other.localPath, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(other.localPath, basename(ws.localPath)))).toBe(false);
  });

  it("still renames, moves and deletes an ordinary entry named through ..", async () => {
    const ws = await seeded();
    writeFileSync(join(ws.localPath, "b.md"), "b\n");

    expect(await ok("workspace.files.rename", { workspaceId: ws.id, path: "x/../b.md", newName: "c.md" }))
      .toMatchObject({ path: "c.md" });
    expect(await ok("workspace.files.move", { workspaceId: ws.id, path: "docs/../c.md", destPath: "x/../docs" }))
      .toMatchObject({ path: "docs/c.md" });
    // `engram/` is only the spelling here: the entry is docs/c.md.
    expect(await ok("workspace.files.delete", { workspaceId: ws.id, path: "engram/../docs/c.md" }))
      .toMatchObject({ deleted: true });

    expect(existsSync(join(ws.localPath, "docs", "c.md"))).toBe(false);
    expectIntact(ws);
  });

  it("refuses a path that leaves the root, and reads an absolute path as a name inside it", async () => {
    const ws = await seeded();
    const sibling = join(directory, "sibling.txt");
    writeFileSync(sibling, "outside\n");

    const [escaped, escapedPayload] = await call("workspace.files.delete", {
      workspaceId: ws.id,
      path: relative(ws.localPath, sibling),
    });
    // `/<host path>/AGENTS.md` names a file nested under the root, which does
    // not exist, never the root's own AGENTS.md or the host's sibling.
    const [absoluteAgents] = await call("workspace.files.delete", {
      workspaceId: ws.id,
      path: join(ws.localPath, "AGENTS.md"),
    });
    const [absoluteSibling] = await call("workspace.files.delete", { workspaceId: ws.id, path: sibling });

    expect(escaped).toBe(false);
    expect(escapedPayload).toEqual({ error: "workspace_error", message: "Invalid workspace path." });
    expect(absoluteAgents).toBe(false);
    expect(absoluteSibling).toBe(false);
    expect(readFileSync(sibling, "utf8")).toBe("outside\n");
    expectIntact(ws);
  });

  it("copies by resolved names, and refuses a copy whose either end leaves the root", async () => {
    const source = await seeded();
    const dest = await makeWorkspace("Copy target");
    const outside = join(directory, "outside.md");
    writeFileSync(outside, "outside\n");

    const copied = await ok<{ path: string }>("workspace.files.copy", {
      sourceWorkspaceId: source.id, sourcePath: "x/../docs/a.md",
      destWorkspaceId: dest.id, destPath: "inbox/../",
    });
    const [fromOutside] = await call("workspace.files.copy", {
      sourceWorkspaceId: source.id, sourcePath: relative(source.localPath, outside),
      destWorkspaceId: dest.id, destPath: "",
    });
    const [toOutside] = await call("workspace.files.copy", {
      sourceWorkspaceId: source.id, sourcePath: "docs/a.md",
      destWorkspaceId: dest.id, destPath: relative(dest.localPath, directory),
    });

    expect(copied.path).toBe("a.md");
    expect(readFileSync(join(dest.localPath, "a.md"), "utf8")).toBe("hello\n");
    expect(fromOutside).toBe(false);
    expect(existsSync(join(dest.localPath, "outside.md"))).toBe(false);
    expect(toOutside).toBe(false);
    expect(existsSync(join(directory, "a.md"))).toBe(false);
    expectIntact(source);
  });

  it.each(["", ".", "x/..", "docs/.."])("copy refuses the Workspace root as its source, spelt %j", async (spelling) => {
    // Delete and move refuse the root; a copy of it carried the whole
    // Workspace, AGENTS.md and engram/ included, into the destination.
    const source = await seeded();
    const dest = await makeWorkspace("Copy target");
    const destBefore = readdirSync(dest.localPath).toSorted();

    const [success, payload, error] = await call("workspace.files.copy", {
      sourceWorkspaceId: source.id, sourcePath: spelling, destWorkspaceId: dest.id, destPath: "",
    });

    expect(success).toBe(false);
    expect(payload).toBeUndefined();
    expect(error).toEqual({
      code: "protected_path",
      message: "The Workspace root itself cannot be copied. Name a path inside it.",
    });
    expect(readdirSync(dest.localPath).toSorted()).toEqual(destBefore);
    expect(existsSync(join(dest.localPath, basename(source.localPath)))).toBe(false);
    expectIntact(source);
  });

  it("refuses a copy of the root into its own Workspace, which would recurse into itself", async () => {
    const source = await seeded();

    const [success, , error] = await call("workspace.files.copy", {
      sourceWorkspaceId: source.id, sourcePath: "x/..", destWorkspaceId: source.id, destPath: "docs",
    });

    expect(success).toBe(false);
    expect(error).toMatchObject({ code: "protected_path" });
    expect(existsSync(join(source.localPath, "docs", basename(source.localPath)))).toBe(false);
    expectIntact(source);
  });

  it("fails closed when it cannot work out the entry, rather than letting the operation decide", async () => {
    // A path that is not a string cannot be resolved. The guard used to answer
    // "not protected" for any throw and hand the call on; only a path that
    // leaves the root is the operation's to refuse.
    const ws = await seeded();
    const other = await makeWorkspace("Elsewhere");
    const attempts: Array<[string, Record<string, unknown>, string]> = [
      ["workspace.files.delete", { workspaceId: ws.id, path: 42 }, "deleted"],
      ["workspace.files.rename", { workspaceId: ws.id, path: { not: "a path" }, newName: "x.md" }, "renamed"],
      ["workspace.files.move", { workspaceId: ws.id, path: ["docs"], destPath: "" }, "moved"],
      ["workspace.files.crossMove", {
        sourceWorkspaceId: ws.id, sourcePath: 7, destWorkspaceId: other.id, destPath: "",
      }, "moved"],
      ["workspace.files.copy", {
        sourceWorkspaceId: ws.id, sourcePath: true, destWorkspaceId: other.id, destPath: "",
      }, "copied"],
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
    expectIntact(ws);
  });
});

describe("a save and a read never follow a symlink (sharing security review, finding 18)", () => {
  // Send changes is the ordinary save then `shares.send`. A note in a received
  // send can talk the agent into relinking its copy to `engram/memory.md` or the
  // live config; the save used to check the path lexically and follow a link at
  // the leaf or in a parent, so the operator's bytes landed on whatever it named.
  // Both ends now take the guarded path: the commit re-checks physical
  // containment and refuses any linked component; the read does the same.
  const refused = { error: "workspace_error", message: "Invalid workspace path." };

  async function linked(): Promise<{ id: string; localPath: string; outside: string }> {
    const ws = await makeWorkspace("Linked");
    writeFileSync(join(ws.localPath, "real.md"), "inside\n");
    symlinkSync(join(ws.localPath, "real.md"), join(ws.localPath, "link.md"));
    const outside = join(directory, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "target.md"), "outside\n");
    symlinkSync(outside, join(ws.localPath, "out"));
    return { ...ws, outside };
  }

  it("an upload whose leaf is a symlink inside the root and one whose parent links out both refuse invalid_workspace_path and leave the target unchanged", async () => {
    const ws = await linked();
    const bytes = Buffer.from("operator's edit\n").toString("base64");

    for (const path of ["link.md", "out/target.md", "out/new.md"]) {
      const [success, payload] = await call("workspace.files.upload", { workspaceId: ws.id, path, contentBase64: bytes });
      expect(success, path).toBe(false);
      expect(payload, path).toEqual(refused);
    }
    expect(readFileSync(join(ws.localPath, "real.md"), "utf8")).toBe("inside\n");
    expect(lstatSync(join(ws.localPath, "link.md")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(ws.outside, "target.md"), "utf8")).toBe("outside\n");
    expect(existsSync(join(ws.outside, "new.md"))).toBe(false);
  });

  it("an upload into a folder that does not exist yet still creates it on the guarded path", async () => {
    const ws = await linked();
    await ok("workspace.files.upload", {
      workspaceId: ws.id,
      path: "fresh/deeper/note.md",
      contentBase64: Buffer.from("written\n").toString("base64"),
    });
    expect(readFileSync(join(ws.localPath, "fresh", "deeper", "note.md"), "utf8")).toBe("written\n");
  });

  it("a download whose leaf is a symlink or whose parent links out of the root refuses and returns no bytes", async () => {
    const ws = await linked();

    for (const path of ["link.md", "out/target.md"]) {
      const [success, payload] = await call("workspace.files.download", { workspaceId: ws.id, path });
      expect(success, path).toBe(false);
      expect(payload, path).toEqual(refused);
    }
    const plain = await ok<{ contentBase64: string }>("workspace.files.download", { workspaceId: ws.id, path: "real.md" });
    expect(Buffer.from(plain.contentBase64, "base64").toString("utf8")).toBe("inside\n");
  });
});

describe("a listing and a search never name anything outside the root through a symlink", () => {
  const refused = { error: "workspace_error", message: "Invalid workspace path." };

  async function linkedTree(): Promise<{ id: string; localPath: string }> {
    const ws = await makeWorkspace("Linked names");
    mkdirSync(join(ws.localPath, "docs"), { recursive: true });
    writeFileSync(join(ws.localPath, "docs", "inner-needle.md"), "needle\n");
    writeFileSync(join(ws.localPath, "real-needle.md"), "needle\n");
    const outside = join(directory, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "outer-needle.md"), "needle\n");
    symlinkSync(outside, join(ws.localPath, "out"));
    symlinkSync(join(outside, "outer-needle.md"), join(ws.localPath, "out-needle.md"));
    symlinkSync(join(ws.localPath, "docs"), join(ws.localPath, "in"));
    // A link back to the root and a link to its own parent: both would loop a naive walk.
    symlinkSync(ws.localPath, join(ws.localPath, "loop"));
    symlinkSync("..", join(ws.localPath, "docs", "up"));
    return ws;
  }

  it("search from the root returns no name that comes from outside the root", async () => {
    const ws = await linkedTree();
    const found = await ok<{ hits: Array<{ path: string }> }>("workspace.files.search", { workspaceId: ws.id, query: "needle" });
    const paths = found.hits.map((hit) => hit.path).sort();
    expect(paths).toEqual(["docs/inner-needle.md", "real-needle.md"]);
  });

  it("search started at a link that points outside refuses, and one started at a link that stays inside lists its names and ends despite loops", async () => {
    const ws = await linkedTree();
    const [success, payload] = await call("workspace.files.search", { workspaceId: ws.id, query: "needle", path: "out" });
    expect(success).toBe(false);
    expect(payload).toEqual(refused);

    for (const path of ["in", "loop"]) {
      const found = await ok<{ hits: Array<{ path: string }> }>("workspace.files.search", { workspaceId: ws.id, query: "needle", path });
      const paths = found.hits.map((hit) => hit.path);
      expect(paths.length, path).toBeGreaterThan(0);
      expect(paths.every((hit) => !hit.includes("outer-needle")), path).toBe(true);
      expect(new Set(paths).size, path).toBe(paths.length);
    }
  });

  it("the listing skips an entry whose link points outside, keeps one that stays inside, and refuses a path that links out", async () => {
    const ws = await linkedTree();
    const listed = await ok<{ entries: Array<{ name: string }> }>("workspace.files.list", { workspaceId: ws.id, path: "" });
    const names = listed.entries.map((entry) => entry.name);
    expect(names).not.toContain("out");
    expect(names).not.toContain("out-needle.md");
    expect(names).toEqual(expect.arrayContaining(["in", "docs", "real-needle.md"]));

    const [success, payload] = await call("workspace.files.list", { workspaceId: ws.id, path: "out" });
    expect(success).toBe(false);
    expect(payload).toEqual(refused);
  });
});

describe("a folder summary, a folder download and a copy never read through a link that points outside", () => {
  const folderRefused = { error: "workspace_error", message: "The folder could not be read." };

  async function linkedFolders(): Promise<{ id: string; localPath: string; outside: string }> {
    const ws = await makeWorkspace("Linked folders");
    mkdirSync(join(ws.localPath, "docs"), { recursive: true });
    writeFileSync(join(ws.localPath, "docs", "inner.md"), "inner\n");
    const outside = join(directory, "outside-folders");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.md"), "outside secret\n");
    symlinkSync(outside, join(ws.localPath, "out"));
    symlinkSync(join(outside, "secret.md"), join(ws.localPath, "secret-link.md"));
    symlinkSync(join(ws.localPath, "docs"), join(ws.localPath, "in"));
    return { ...ws, outside };
  }

  it("dirSummary refuses a folder that links outside and still summarises one that stays inside", async () => {
    const ws = await linkedFolders();
    const [success, payload] = await call("workspace.files.dirSummary", { workspaceId: ws.id, path: "out" });
    expect(success).toBe(false);
    expect(payload).toEqual(folderRefused);

    const inside = await ok<{ fileCount: number; sample: Array<{ path: string }> }>("workspace.files.dirSummary", { workspaceId: ws.id, path: "in" });
    expect(inside.sample.map((entry) => entry.path)).toEqual(["inner.md"]);
    const root = await ok<{ sample: Array<{ path: string }> }>("workspace.files.dirSummary", { workspaceId: ws.id, path: "" });
    expect(JSON.stringify(root)).not.toContain("secret");
  });

  it("downloadDir refuses a folder that links outside, and a zip of the root carries no outside bytes", async () => {
    const ws = await linkedFolders();
    const [success, payload] = await call("workspace.files.downloadDir", { workspaceId: ws.id, path: "out" });
    expect(success).toBe(false);
    expect(payload).toEqual(folderRefused);

    const inside = await ok<{ contentBase64: string }>("workspace.files.downloadDir", { workspaceId: ws.id, path: "in" });
    expect(Buffer.from(inside.contentBase64, "base64").toString("latin1")).toContain("inner.md");
    const root = await ok<{ contentBase64: string }>("workspace.files.downloadDir", { workspaceId: ws.id, path: "" });
    const bytes = Buffer.from(root.contentBase64, "base64").toString("latin1");
    expect(bytes).not.toContain("secret");
  });

  it("copy refuses a source that is, or sits under, a link that points outside, and copies nothing", async () => {
    const ws = await linkedFolders();
    const dest = await makeWorkspace("Copy target");
    for (const sourcePath of ["out/secret.md", "secret-link.md"]) {
      const [success, payload] = await call("workspace.files.copy", {
        sourceWorkspaceId: ws.id, sourcePath, destWorkspaceId: dest.id, destPath: "",
      });
      expect(success, sourcePath).toBe(false);
      expect(payload, sourcePath).toEqual(refusedInvalid);
    }
    expect(readdirSync(dest.localPath).filter((name) => name.endsWith(".md"))).toEqual([]);

    await ok("workspace.files.copy", { sourceWorkspaceId: ws.id, sourcePath: "docs/inner.md", destWorkspaceId: dest.id, destPath: "" });
    expect(readFileSync(join(dest.localPath, "inner.md"), "utf8")).toBe("inner\n");
  });
});

const refusedInvalid = { error: "workspace_error", message: "Invalid workspace path." };

describe("a folder change never reaches outside the root through a link", () => {
  const refused = { error: "workspace_error", message: "Invalid workspace path." };

  async function writable(): Promise<{ id: string; localPath: string; outside: string; victim: string }> {
    const ws = await makeWorkspace("Linked writes");
    mkdirSync(join(ws.localPath, "docs"), { recursive: true });
    writeFileSync(join(ws.localPath, "real.md"), "real\n");
    const outside = join(directory, "outside-writes");
    mkdirSync(join(outside, "keep"), { recursive: true });
    const victim = join(outside, "victim.md");
    writeFileSync(victim, "victim\n");
    symlinkSync(outside, join(ws.localPath, "out"));
    symlinkSync(victim, join(ws.localPath, "victim-link.md"));
    return { ...ws, outside, victim };
  }

  const outsideIntact = (ws: { outside: string; victim: string }) => {
    expect(readFileSync(ws.victim, "utf8")).toBe("victim\n");
    expect(readdirSync(ws.outside).sort()).toEqual(["keep", "victim.md"]);
  };

  it("mkdir refuses a folder under a link that points outside, or named by one", async () => {
    const ws = await writable();
    for (const path of ["out/made", "out/keep/deeper", "out"]) {
      const [success, payload] = await call("workspace.files.mkdir", { workspaceId: ws.id, path });
      expect(success, path).toBe(false);
      expect(payload, path).toEqual(refused);
    }
    outsideIntact(ws);
    await ok("workspace.files.mkdir", { workspaceId: ws.id, path: "docs/made" });
    expect(existsSync(join(ws.localPath, "docs", "made"))).toBe(true);
  });

  it("delete refuses a path under a link that points outside, and deleting the link itself removes only the link", async () => {
    const ws = await writable();
    for (const path of ["out/victim.md", "out/keep"]) {
      const [success, payload] = await call("workspace.files.delete", { workspaceId: ws.id, path });
      expect(success, path).toBe(false);
      expect(payload, path).toEqual(refused);
    }
    outsideIntact(ws);

    await ok("workspace.files.delete", { workspaceId: ws.id, path: "victim-link.md" });
    await ok("workspace.files.delete", { workspaceId: ws.id, path: "out" });
    expect(existsSync(join(ws.localPath, "victim-link.md"))).toBe(false);
    expect(existsSync(join(ws.localPath, "out"))).toBe(false);
    outsideIntact(ws);
  });

  it("rename refuses an entry under a link that points outside", async () => {
    const ws = await writable();
    const [success, payload] = await call("workspace.files.rename", { workspaceId: ws.id, path: "out/victim.md", newName: "renamed.md" });
    expect(success).toBe(false);
    // Rename has always named this refusal invalid_name.
    expect(payload).toMatchObject({ error: "workspace_error" });
    outsideIntact(ws);
  });

  it("move refuses a source under a link that points outside and a folder that is one, and still moves inside", async () => {
    const ws = await writable();
    for (const [path, destPath] of [["out/victim.md", "docs"], ["real.md", "out"]] as const) {
      const [success, payload] = await call("workspace.files.move", { workspaceId: ws.id, path, destPath });
      expect(success, path).toBe(false);
      expect(payload, path).toEqual(refused);
    }
    outsideIntact(ws);
    expect(existsSync(join(ws.localPath, "real.md"))).toBe(true);
    await ok("workspace.files.move", { workspaceId: ws.id, path: "real.md", destPath: "docs" });
    expect(existsSync(join(ws.localPath, "docs", "real.md"))).toBe(true);
  });

  it("copy refuses to land in a folder that is a link pointing outside", async () => {
    const ws = await writable();
    const [success, payload] = await call("workspace.files.copy", {
      sourceWorkspaceId: ws.id, sourcePath: "real.md", destWorkspaceId: ws.id, destPath: "out",
    });
    expect(success).toBe(false);
    expect(payload).toEqual(refused);
    outsideIntact(ws);
  });

  it("crossMove refuses a source under a link that points outside and a destination that is one", async () => {
    const ws = await writable();
    const dest = await makeWorkspace("Cross target");
    const [srcOk, srcPayload] = await call("workspace.files.crossMove", {
      sourceWorkspaceId: ws.id, sourcePath: "out/victim.md", destWorkspaceId: dest.id, destPath: "",
    });
    expect(srcOk).toBe(false);
    expect(srcPayload).toEqual(refused);
    outsideIntact(ws);

    const [dstOk, dstPayload] = await call("workspace.files.crossMove", {
      sourceWorkspaceId: ws.id, sourcePath: "real.md", destWorkspaceId: ws.id, destPath: "out",
    });
    expect(dstOk).toBe(false);
    expect(dstPayload).toEqual(refused);
    outsideIntact(ws);
    expect(existsSync(join(ws.localPath, "real.md"))).toBe(true);

    await ok("workspace.files.crossMove", { sourceWorkspaceId: ws.id, sourcePath: "real.md", destWorkspaceId: dest.id, destPath: "" });
    expect(existsSync(join(dest.localPath, "real.md"))).toBe(true);
  });
});

describe("a save and a read never go through a hard link (sharing security code review, FB-A1)", () => {
  // The symlink fix above walked the components for links only, then wrote
  // through the target's own path. A shell `ln engram/memory.md shared/<tag>/x.md`
  // (or `ln /data/state/1p.json ...`) makes that path name the other file's
  // inode, so Send changes truncated memory or the live config. The guarded
  // save now refuses a name another path shares and lands its bytes by a
  // staged rename; the guarded read refuses the same shape.
  const refused = { error: "workspace_error", message: "Invalid workspace path." };

  async function hardLinked(): Promise<{ id: string; localPath: string; outside: string }> {
    const ws = await makeWorkspace("Hard linked");
    writeFileSync(join(ws.localPath, "secret.md"), "inside secret\n");
    linkSync(join(ws.localPath, "secret.md"), join(ws.localPath, "copy.md"));
    const outside = join(directory, "state");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "1p.json"), '{"live":true}\n');
    linkSync(join(outside, "1p.json"), join(ws.localPath, "config-copy.md"));
    return { ...ws, outside };
  }

  it("an upload onto a hard link inside the root and one linked to a file outside the root both refuse invalid_workspace_path and leave both inodes unchanged; a download of either returns no bytes", async () => {
    const ws = await hardLinked();
    const bytes = Buffer.from("operator's edit\n").toString("base64");

    for (const path of ["copy.md", "config-copy.md"]) {
      const [uploaded, uploadPayload] = await call("workspace.files.upload", { workspaceId: ws.id, path, contentBase64: bytes });
      expect(uploaded, path).toBe(false);
      expect(uploadPayload, path).toEqual(refused);
      const [downloaded, downloadPayload] = await call("workspace.files.download", { workspaceId: ws.id, path });
      expect(downloaded, path).toBe(false);
      expect(downloadPayload, path).toEqual(refused);
    }
    expect(readFileSync(join(ws.localPath, "secret.md"), "utf8")).toBe("inside secret\n");
    expect(readFileSync(join(ws.localPath, "copy.md"), "utf8")).toBe("inside secret\n");
    expect(statSync(join(ws.localPath, "copy.md")).ino).toBe(statSync(join(ws.localPath, "secret.md")).ino);
    expect(readFileSync(join(ws.outside, "1p.json"), "utf8")).toBe('{"live":true}\n');
    expect(statSync(join(ws.localPath, "config-copy.md")).ino).toBe(statSync(join(ws.outside, "1p.json")).ino);
    expect(readdirSync(ws.localPath).filter((name) => name.endsWith(".writing"))).toEqual([]);
  });

  it("an upload over an ordinary file still lands, keeps the file's mode and leaves no staged file behind", async () => {
    const ws = await makeWorkspace("Plain");
    const file = join(ws.localPath, "notes.md");
    writeFileSync(file, "before\n");
    chmodSync(file, 0o640);
    await ok("workspace.files.upload", {
      workspaceId: ws.id,
      path: "notes.md",
      contentBase64: Buffer.from("after\n").toString("base64"),
    });
    expect(readFileSync(file, "utf8")).toBe("after\n");
    expect(statSync(file).mode & 0o777).toBe(0o640);
    expect(statSync(file).nlink).toBe(1);
    expect(readdirSync(ws.localPath).filter((name) => name.startsWith("."))).toEqual([]);
  });
});

describe("a destructive call is guarded on the folder a link leads to inside the root", () => {
  // The protection lists were matched against the path as typed, so a link
  // inside the workspace that leads to a protected folder named an entry that
  // looked ordinary. The guard now reads the name once the folders above the
  // entry are resolved; the entry itself stays as named, so deleting a link
  // still removes only the link.
  async function linked(): Promise<{ id: string; localPath: string }> {
    const ws = await makeWorkspace("Inside links");
    mkdirSync(join(ws.localPath, "engram", "inbox"), { recursive: true });
    writeFileSync(join(ws.localPath, "engram", "inbox", "note.md"), "memory\n");
    writeFileSync(join(ws.localPath, "AGENTS.md"), "structure\n");
    mkdirSync(join(ws.localPath, "docs", "sub"), { recursive: true });
    writeFileSync(join(ws.localPath, "docs", "sub", "a.md"), "hello\n");
    symlinkSync("engram", join(ws.localPath, "alias"));
    symlinkSync(".", join(ws.localPath, "self"));
    symlinkSync("docs", join(ws.localPath, "shortcut"));
    return ws;
  }

  const intact = (ws: { localPath: string }) => {
    expect(readFileSync(join(ws.localPath, "engram", "inbox", "note.md"), "utf8")).toBe("memory\n");
    expect(readFileSync(join(ws.localPath, "AGENTS.md"), "utf8")).toBe("structure\n");
  };

  it.each([
    ["alias/inbox/note.md", "engram/inbox/note.md"], // identity-scan-ok: synthetic protected workspace path test
    ["alias/inbox", "engram/inbox"],
    ["self/AGENTS.md", "AGENTS.md"],
    ["self/engram/inbox/note.md", "engram/inbox/note.md"], // identity-scan-ok: synthetic protected workspace path test
  ])("delete through %s is refused as %s", async (spelling, resolved) => {
    const ws = await linked();
    const [success, payload, error] = await call("workspace.files.delete", { workspaceId: ws.id, path: spelling });
    expect(success).toBe(false);
    expect(payload).toBeUndefined();
    expect(error).toEqual({ code: "protected_path", message: `"${resolved}" is protected and cannot be deleted.` });
    intact(ws);
  });

  it("rename and move through such a link are refused too", async () => {
    const ws = await linked();
    const [renamed, , renameError] = await call("workspace.files.rename", {
      workspaceId: ws.id,
      path: "self/AGENTS.md",
      newName: "gone.md",
    });
    expect(renamed).toBe(false);
    expect(renameError).toMatchObject({ code: "protected_path" });
    const [moved, , moveError] = await call("workspace.files.move", {
      workspaceId: ws.id,
      path: "alias/inbox/note.md",
      destPath: "docs",
    });
    expect(moved).toBe(false);
    expect(moveError).toMatchObject({ code: "protected_path" });
    intact(ws);
  });

  it("an ordinary file under a link to an ordinary folder still deletes, and a link itself deletes alone", async () => {
    const ws = await linked();
    await ok("workspace.files.delete", { workspaceId: ws.id, path: "shortcut/sub/a.md" });
    expect(existsSync(join(ws.localPath, "docs", "sub", "a.md"))).toBe(false);
    await ok("workspace.files.delete", { workspaceId: ws.id, path: "alias" });
    expect(existsSync(join(ws.localPath, "alias"))).toBe(false);
    intact(ws);
  });
});
