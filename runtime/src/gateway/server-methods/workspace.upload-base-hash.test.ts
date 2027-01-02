import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { lockKeyFor, workspaceFileLock } from "../../workspaces/tools/shared.js";
import { workspaceHandlers } from "./workspace.js";

/**
 * Optimistic concurrency (`baseHash`) on `workspace.files.upload`.
 *
 * Callers that read a file before editing pass its raw-byte SHA-256 as
 * `baseHash` (or `null` when creating a file expected not to exist yet) so a
 * concurrent edit is never silently overwritten. Without `baseHash`, every
 * behaviour and error shape stays identical to before.
 */

type Responded = [ok: boolean, payload?: unknown, error?: unknown];

let directory: string;
let previousBase: string | undefined;

function sha256(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function b64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

async function call(method: keyof typeof workspaceHandlers, params: Record<string, unknown>): Promise<Responded> {
  const seen: Responded[] = [];
  const handler = workspaceHandlers[method] as (opts: {
    params: Record<string, unknown>;
    respond: (...args: Responded) => void;
  }) => Promise<void> | void;
  await handler({ params, respond: (...args: Responded) => seen.push(args) });
  return seen[0] ?? [false];
}

async function ok<T>(method: keyof typeof workspaceHandlers, params: Record<string, unknown>): Promise<T> {
  const [success, payload] = await call(method, params);
  if (!success) {
    throw new Error(`${method} failed: ${JSON.stringify(payload)}`);
  }
  return payload as T;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "workspace-upload-base-hash-"));
  setPlayerOneDbPathForTests(":memory:");
  setOrchestrationDbPathForTests(":memory:");
  previousBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspaces");
});

afterEach(() => {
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

describe("workspace.files.upload with baseHash", () => {
  it("refuses with file_changed and leaves the newer content intact when the file changed", async () => {
    const ws = await ok<{ id: string; localPath: string }>("workspace.create", { name: "Notes" });
    const file = join(ws.localPath, "draft.md");
    writeFileSync(file, "first version\n");
    const baseHash = sha256("first version\n");
    writeFileSync(file, "agent updated\n");

    const [success, payload] = await call("workspace.files.upload", {
      workspaceId: ws.id,
      path: "draft.md",
      contentBase64: b64("phone edit\n"),
      overwrite: true,
      baseHash,
    });

    expect(success).toBe(false);
    expect(payload).toMatchObject({ error: "file_changed" });
    expect(readFileSync(file, "utf8")).toBe("agent updated\n");
    expect(readdirSync(ws.localPath).filter((name) => name.endsWith(".writing"))).toEqual([]);
  });

  it("refuses with file_gone when the file or its parent folder is missing, without creating folders", async () => {
    const ws = await ok<{ id: string; localPath: string }>("workspace.create", { name: "Notes" });
    const file = join(ws.localPath, "gone.md");
    writeFileSync(file, "before\n");
    const baseHash = sha256("before\n");
    unlinkSync(file);

    const [goneOk, gonePayload] = await call("workspace.files.upload", {
      workspaceId: ws.id,
      path: "gone.md",
      contentBase64: b64("after\n"),
      baseHash,
    });
    expect(goneOk).toBe(false);
    expect(gonePayload).toMatchObject({ error: "file_gone" });
    expect(existsSync(file)).toBe(false);

    const [missingParentOk, missingParentPayload] = await call("workspace.files.upload", {
      workspaceId: ws.id,
      path: "missing-dir/gone.md",
      contentBase64: b64("after\n"),
      baseHash,
    });
    expect(missingParentOk).toBe(false);
    expect(missingParentPayload).toMatchObject({ error: "file_gone" });
    expect(existsSync(join(ws.localPath, "missing-dir"))).toBe(false);
  });

  it("writes when baseHash matches (case-insensitive) and treats a repeated save as an idempotent no-op", async () => {
    const ws = await ok<{ id: string; localPath: string }>("workspace.create", { name: "Notes" });
    const file = join(ws.localPath, "memo.md");
    writeFileSync(file, "v1\n");
    const v1Hash = sha256("v1\n");

    const first = await ok<{ path: string; size: number; modifiedAt: string }>("workspace.files.upload", {
      workspaceId: ws.id,
      path: "memo.md",
      contentBase64: b64("v2\n"),
      overwrite: true,
      baseHash: v1Hash.toUpperCase(),
    });
    expect(first.path).toBe("memo.md");
    expect(readFileSync(file, "utf8")).toBe("v2\n");
    const afterFirst = statSync(file);

    // Same request sent again after a lost reply: file already holds v2, so it
    // succeeds without writing or replacing the inode.
    const second = await ok<{ path: string; size: number; modifiedAt: string }>("workspace.files.upload", {
      workspaceId: ws.id,
      path: "memo.md",
      contentBase64: b64("v2\n"),
      overwrite: true,
      baseHash: v1Hash,
    });
    expect(second.path).toBe("memo.md");
    expect(readFileSync(file, "utf8")).toBe("v2\n");
    const afterSecond = statSync(file);
    expect(afterSecond.ino).toBe(afterFirst.ino);
    expect(afterSecond.mtimeMs).toBe(afterFirst.mtimeMs);
  });

  it("supports baseHash: null for create-only and refuses file_exists when a file is already there", async () => {
    const ws = await ok<{ id: string; localPath: string }>("workspace.create", { name: "Notes" });

    await ok("workspace.files.upload", {
      workspaceId: ws.id,
      path: "fresh/new.md",
      contentBase64: b64("created\n"),
      baseHash: null,
    });
    expect(readFileSync(join(ws.localPath, "fresh", "new.md"), "utf8")).toBe("created\n");

    const [existsOk, existsPayload] = await call("workspace.files.upload", {
      workspaceId: ws.id,
      path: "fresh/new.md",
      contentBase64: b64("overwrite attempt\n"),
      overwrite: true,
      baseHash: null,
    });
    expect(existsOk).toBe(false);
    expect(existsPayload).toMatchObject({ error: "file_exists" });
    expect(readFileSync(join(ws.localPath, "fresh", "new.md"), "utf8")).toBe("created\n");

    // Even identical bytes refuse file_exists when the caller asserted no file yet.
    const [sameBytesOk, sameBytesPayload] = await call("workspace.files.upload", {
      workspaceId: ws.id,
      path: "fresh/new.md",
      contentBase64: b64("created\n"),
      baseHash: null,
    });
    expect(sameBytesOk).toBe(false);
    expect(sameBytesPayload).toMatchObject({ error: "file_exists" });
  });

  it("refuses malformed baseHash values with invalid_base_hash without writing", async () => {
    const ws = await ok<{ id: string; localPath: string }>("workspace.create", { name: "Notes" });
    const file = join(ws.localPath, "a.md");
    writeFileSync(file, "keep\n");

    for (const bad of ["", "abcd", "z".repeat(64), 123, true, {}]) {
      const label = JSON.stringify(bad);
      const [success, payload] = await call("workspace.files.upload", {
        workspaceId: ws.id,
        path: "a.md",
        contentBase64: b64("new\n"),
        baseHash: bad,
      });
      expect(success, label).toBe(false);
      expect(payload, label).toMatchObject({ error: "invalid_base_hash" });
    }
    expect(readFileSync(file, "utf8")).toBe("keep\n");
  });

  it("behaves as today when baseHash is omitted, including creating missing folders and overwrite: false", async () => {
    const ws = await ok<{ id: string; localPath: string }>("workspace.create", { name: "Notes" });

    const created = await ok<{ path: string; size: number; modifiedAt: string }>("workspace.files.upload", {
      workspaceId: ws.id,
      path: "deep/nested/note.md",
      contentBase64: b64("v1\n"),
    });
    expect(created.path).toBe("deep/nested/note.md");
    expect(created).toHaveProperty("modifiedAt");

    // Unconditional overwrite still succeeds without baseHash.
    await ok("workspace.files.upload", {
      workspaceId: ws.id,
      path: "deep/nested/note.md",
      contentBase64: b64("v2\n"),
    });
    expect(readFileSync(join(ws.localPath, "deep", "nested", "note.md"), "utf8")).toBe("v2\n");

    // overwrite: false without baseHash keeps its existing workspace_error shape.
    const [existsOk, existsPayload] = await call("workspace.files.upload", {
      workspaceId: ws.id,
      path: "deep/nested/note.md",
      contentBase64: b64("v3\n"),
      overwrite: false,
    });
    expect(existsOk).toBe(false);
    expect(existsPayload).toEqual({ error: "workspace_error", message: "Target file already exists." });
  });

  it("refuses symlinks, hard links, outside paths, and directories as workspace_error before comparing baseHash", async () => {
    const ws = await ok<{ id: string; localPath: string }>("workspace.create", { name: "Linked" });
    const outside = join(directory, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.md"), "outside\n");
    writeFileSync(join(ws.localPath, "real.md"), "inside\n");
    symlinkSync(join(ws.localPath, "real.md"), join(ws.localPath, "link.md"));
    symlinkSync(outside, join(ws.localPath, "out"));
    linkSync(join(ws.localPath, "real.md"), join(ws.localPath, "hard.md"));
    mkdirSync(join(ws.localPath, "folder"));

    const expectedHash = sha256("inside\n");
    for (const baseHash of [expectedHash, null] as const) {
      for (const target of ["link.md", "out/secret.md", "out/new.md", "hard.md", "../outside/secret.md", "folder"]) {
        const [success, payload] = await call("workspace.files.upload", {
          workspaceId: ws.id,
          path: target,
          contentBase64: b64("bad\n"),
          baseHash,
        });
        expect(success, `${target} (${String(baseHash)})`).toBe(false);
        expect(payload, `${target} (${String(baseHash)})`).toEqual({
          error: "workspace_error",
          message: "Invalid workspace path.",
        });
      }
    }
    expect(readFileSync(join(ws.localPath, "real.md"), "utf8")).toBe("inside\n");
    expect(readFileSync(join(outside, "secret.md"), "utf8")).toBe("outside\n");
  });

  it("waits on workspaceFileLock so an in-progress tool write finishes before baseHash is checked", async () => {
    const ws = await ok<{ id: string; localPath: string }>("workspace.create", { name: "Locked" });
    const file = join(ws.localPath, "shared.md");
    writeFileSync(file, "v1\n");
    const v1Hash = sha256("v1\n");
    const ref = { provider: "local" as const, uri: ws.localPath };

    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let entered = false;
    const holder = workspaceFileLock.enqueue(lockKeyFor(ref, "shared.md"), async () => {
      entered = true;
      await lockHeld;
      writeFileSync(file, "tool edit\n");
    });

    while (!entered) {
      await Promise.resolve();
    }

    let settled = false;
    const uploadPromise = call("workspace.files.upload", {
      workspaceId: ws.id,
      path: "shared.md",
      contentBase64: b64("phone edit\n"),
      baseHash: v1Hash,
    }).finally(() => {
      settled = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(settled).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("v1\n");

    releaseLock();
    await holder;
    const [success, payload] = await uploadPromise;
    expect(success).toBe(false);
    expect(payload).toMatchObject({ error: "file_changed" });
    expect(readFileSync(file, "utf8")).toBe("tool edit\n");
  });

  it("refuses with file_gone when a parent directory was replaced by a regular file", async () => {
    const ws = await ok<{ id: string; localPath: string }>("workspace.create", { name: "Notes" });
    const blocker = join(ws.localPath, "notes");
    writeFileSync(blocker, "now a file\n");

    const [success, payload] = await call("workspace.files.upload", {
      workspaceId: ws.id,
      path: "notes/draft.md",
      contentBase64: b64("edit\n"),
      baseHash: sha256("before\n"),
    });

    expect(success).toBe(false);
    expect(payload).toMatchObject({ error: "file_gone" });
    expect(readFileSync(blocker, "utf8")).toBe("now a file\n");
  });

  it("handles empty files with baseHash, including saving empty bytes and retrying without rewriting", async () => {
    const ws = await ok<{ id: string; localPath: string }>("workspace.create", { name: "Empty" });
    const file = join(ws.localPath, "empty.md");
    writeFileSync(file, "");

    await ok("workspace.files.upload", {
      workspaceId: ws.id,
      path: "empty.md",
      contentBase64: b64("filled\n"),
      baseHash: sha256(""),
    });
    expect(readFileSync(file, "utf8")).toBe("filled\n");

    await ok("workspace.files.upload", {
      workspaceId: ws.id,
      path: "empty.md",
      contentBase64: b64(""),
      baseHash: sha256("filled\n"),
    });
    expect(readFileSync(file, "utf8")).toBe("");
    const afterEmpty = statSync(file);

    await ok("workspace.files.upload", {
      workspaceId: ws.id,
      path: "empty.md",
      contentBase64: b64(""),
      baseHash: sha256("filled\n"),
    });
    expect(statSync(file).ino).toBe(afterEmpty.ino);
    expect(statSync(file).mtimeMs).toBe(afterEmpty.mtimeMs);
  });
});
