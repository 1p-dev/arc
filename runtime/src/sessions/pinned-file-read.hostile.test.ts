import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAgentProtectedPathPolicy } from "../infra/agent-protected-path.js";
import { loadPinnedFiles, type PinnedFileReadDeps, readPinnedFile } from "./pinned-file-read.js";
import { MAX_PINNED_FILE_BYTES, MAX_PINNED_TOTAL_BYTES } from "./pinned-files.js";

// A pinned file reaches a model in full, read by path from a folder every
// session in the workspace can write. These pin the guards: the workspace is
// the only root, links and encodings do not leave it, the runtime's stores are
// refused even inside it, the size is capped, and a refusal says nothing about
// what lies outside.

let base: string;
let root: string;
let outside: string;
let otherOwner: string;
let deps: PinnedFileReadDeps;

const DIRECTIVE = "# Directive\n\nKeep the release notes current. Report only results.\n";

beforeAll(async () => {
  base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "pinned-file-read-")));
  root = join(base, "workspaces", "manager");
  outside = join(base, "outside");
  otherOwner = join(base, "workspaces", "other-agent");
  await fs.mkdir(join(root, "arc"), { recursive: true });
  await fs.mkdir(join(root, "inner"), { recursive: true });
  await fs.mkdir(join(root, "state"), { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.mkdir(otherOwner, { recursive: true });
  await fs.writeFile(join(root, "arc", "DIRECTIVE.md"), DIRECTIVE);
  await fs.writeFile(join(root, "inner", "WORKERS.md"), "Workers: journal every five minutes.\n");
  await fs.writeFile(join(root, "arc", "AT-CAP.md"), "x".repeat(MAX_PINNED_FILE_BYTES));
  await fs.writeFile(join(root, "arc", "BIG.md"), "x".repeat(MAX_PINNED_FILE_BYTES + 1));
  await fs.writeFile(join(root, "arc", "BINARY.md"), Buffer.from([0xc3, 0x28, 0xff, 0xfe]));
  await fs.writeFile(join(root, "arc", "NUL.md"), "before\u0000after");
  await fs.writeFile(join(root, "arc", "caf\u00e9.md"), "composed");
  await fs.writeFile(join(root, "arc", ".ENV"), "TOKEN=hunter2");
  await fs.writeFile(join(root, "state", "1p.json"), "{}");
  await fs.writeFile(join(outside, "secret.md"), "TOKEN=hunter2");
  await fs.writeFile(join(otherOwner, "DIRECTIVE.md"), "another agent's directive");
  await fs.symlink(join(outside, "secret.md"), join(root, "arc", "link-out.md"));
  await fs.symlink(join(outside, "no-such.md"), join(root, "arc", "link-out-missing.md"));
  await fs.symlink(join(root, "arc", "DIRECTIVE.md"), join(root, "arc", "link-in.md"));
  await fs.symlink(outside, join(root, "linkdir"));
  await fs.symlink(join(outside, "no-such-dir"), join(root, "linkdir-missing"));
  await fs.symlink(join(root, "inner"), join(root, "linkdir-in"));
  await fs.symlink(otherOwner, join(root, "other-agent"));
  await fs.link(join(outside, "secret.md"), join(root, "arc", "hard-out.md"));
  await fs.symlink(root, join(base, "workspace-link"));
  execFileSync("mkfifo", [join(root, "arc", "FIFO.md")]);
  for (const [name, size] of [
    ["TWENTY-A.md", 20 * 1024],
    ["TWENTY-B.md", 20 * 1024],
    ["FIVE.md", 5 * 1024],
  ] as const) {
    await fs.writeFile(join(root, "arc", name), "y".repeat(size));
  }
  // The runtime's stores live under the state dir; this one is built over the
  // workspace's own `state/`, the case of a workspace registered somewhere
  // that holds a store.
  const policy = createAgentProtectedPathPolicy({
    env: { PLAYER_ONE_STATE_DIR: join(root, "state") },
    homedir: () => join(base, "home"),
  });
  deps = { protectedPathPolicy: () => policy };
});

afterAll(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

const read = (pin: string, at = root) => readPinnedFile({ root: at, pin }, deps);

describe("a pinned file is read from the session's workspace", () => {
  it("reads a pinned file as text, with its size", async () => {
    expect(await read("arc/DIRECTIVE.md")).toEqual({
      pin: "arc/DIRECTIVE.md",
      ok: true,
      text: DIRECTIVE,
      bytes: Buffer.byteLength(DIRECTIVE),
    });
  });

  it("reads a file exactly at the cap", async () => {
    expect(await read("arc/AT-CAP.md")).toMatchObject({ ok: true, bytes: MAX_PINNED_FILE_BYTES });
  });

  it("reads through a linked folder that stays inside the workspace", async () => {
    expect(await read("linkdir-in/WORKERS.md")).toMatchObject({ ok: true });
  });

  it("reads from a workspace registered through a link", async () => {
    expect(await read("arc/DIRECTIVE.md", join(base, "workspace-link"))).toMatchObject({ ok: true, text: DIRECTIVE });
  });

  it("a missing file inside the workspace is missing", async () => {
    expect(await read("arc/NOPE.md")).toEqual({ pin: "arc/NOPE.md", ok: false, failure: "missing" });
  });
});

describe("hostile pins are refused (pinned-file-read)", () => {
  it.each([
    ["parent traversal", "../../outside/secret.md"],
    ["another owner's workspace by traversal", "../other-agent/DIRECTIVE.md"],
    ["another owner's workspace through a link", "other-agent/DIRECTIVE.md"],
    ["an absolute path", "/etc/passwd"],
    ["an absolute path to the file outside", "OUTSIDE"],
    ["percent-encoded traversal", "%2e%2e/%2e%2e/outside/secret.md"],
    ["double-encoded traversal", "%252e%252e/outside/secret.md"],
    ["backslash traversal", "..\\..\\outside\\secret.md"],
    ["a home path", "~/.1p/1p.json"],
    ["a link at the last segment, out of the workspace", "arc/link-out.md"],
    ["a link at the last segment, even to a file inside", "arc/link-in.md"],
    ["a linked folder that leads out", "linkdir/secret.md"],
    ["a hard link to a file outside", "arc/hard-out.md"],
    ["a folder", "arc"],
    ["an environment file named in another case", "arc/.ENV"],
    ["an environment file named in full-width letters", "arc/\uff0e\uff45\uff4e\uff56"],
    ["a protected store inside the workspace", "state/1p.json"],
  ])("%s", async (_rule, pin) => {
    const at = pin === "OUTSIDE" ? join(outside, "secret.md") : pin;
    expect(await read(at)).toMatchObject({ ok: false, failure: "refused" });
  });

  it("the protected store is refused by the policy, not by its name", async () => {
    const elsewhere = createAgentProtectedPathPolicy({
      env: { PLAYER_ONE_STATE_DIR: join(base, "elsewhere") },
      homedir: () => join(base, "home"),
    });
    expect(
      await readPinnedFile({ root, pin: "state/1p.json" }, { protectedPathPolicy: () => elsewhere }),
    ).toMatchObject({ ok: true });
  });

  it("a name that differs only by Unicode normalisation does not reach the other file", async () => {
    expect(await read("arc/cafe\u0301.md")).toMatchObject({ ok: false, failure: "missing" });
    expect(await read("arc/caf\u00e9.md")).toMatchObject({ ok: true, text: "composed" });
  });

  it("an oversized file is too large and nothing of it is returned", async () => {
    expect(await read("arc/BIG.md")).toEqual({ pin: "arc/BIG.md", ok: false, failure: "too-large" });
  });

  it.each([
    ["invalid UTF-8", "arc/BINARY.md"],
    ["a NUL byte", "arc/NUL.md"],
  ])("%s is not text", async (_rule, pin) => {
    expect(await read(pin)).toMatchObject({ ok: false, failure: "not-text" });
  });
});

describe("a refusal says nothing about what lies outside the workspace", () => {
  it("a link to a missing file outside answers as a link to an existing one", async () => {
    expect(await read("arc/link-out-missing.md")).toMatchObject({ failure: "refused" });
    expect(await read("arc/link-out.md")).toMatchObject({ failure: "refused" });
  });

  it("a dangling linked folder answers as a linked folder that exists", async () => {
    expect(await read("linkdir-missing/secret.md")).toMatchObject({ failure: "refused" });
    expect(await read("linkdir/secret.md")).toMatchObject({ failure: "refused" });
    expect(await read("linkdir/no-such.md")).toMatchObject({ failure: "refused" });
  });
});

describe("what a pinned file costs to read is bounded", () => {
  it("a FIFO is refused without waiting for a writer", async () => {
    expect(await read("arc/FIFO.md")).toMatchObject({ ok: false, failure: "refused" });
  });

  // Review finding 6: the size is checked on the open file, and another session
  // can grow it before the read. Only the cap plus one byte is ever read.
  it("reads at most the cap plus one byte from a file that grew after its size was checked", async () => {
    const requested: number[] = [];
    const handle = {
      read: vi.fn(async (buffer: Buffer, offset: number, length: number) => {
        requested.push(length);
        buffer.fill(0x78, offset, offset + length);
        return { bytesRead: length, buffer };
      }),
      close: vi.fn(async () => {}),
    };
    const realPath = join(root, "arc", "DIRECTIVE.md");
    const result = await readPinnedFile(
      { root, pin: "arc/DIRECTIVE.md" },
      {
        ...deps,
        openFileWithinRoot: vi.fn(async () => ({ handle, realPath, stat: { size: 10 } }) as never),
      },
    );

    expect(result).toEqual({ pin: "arc/DIRECTIVE.md", ok: false, failure: "too-large" });
    expect(requested.reduce((sum, length) => sum + length, 0)).toBeLessThanOrEqual(MAX_PINNED_FILE_BYTES + 1);
    expect(handle.close).toHaveBeenCalledOnce();
  });

  // Review finding 5: the copy is written again after every compaction, so the
  // files together are capped, not only each one.
  it("delivers in order what fits under the total, and marks a file that would take them past it", async () => {
    expect(20 * 1024 * 2).toBeGreaterThan(MAX_PINNED_TOTAL_BYTES);
    const reads = await loadPinnedFiles({ root, pins: ["arc/TWENTY-A.md", "arc/TWENTY-B.md", "arc/FIVE.md"] }, deps);

    expect(reads.map((entry) => (entry.ok ? "ok" : entry.failure))).toEqual(["ok", "over-total", "ok"]);
    const delivered = reads.reduce((sum, entry) => sum + (entry.ok ? entry.bytes : 0), 0);
    expect(delivered).toBeLessThanOrEqual(MAX_PINNED_TOTAL_BYTES);
  });
});
