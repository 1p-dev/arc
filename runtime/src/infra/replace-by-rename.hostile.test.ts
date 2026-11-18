/**
 * A hard link to the config holds nothing once the config is rewritten (#95).
 *
 * The readers refuse a file with more than one link, so a link an agent's
 * shell makes to the config (`ln ~/.1p/1p.json drafts/notes.json`) is refused
 * while both names exist. The config is rewritten by temp file and rename,
 * which takes only the config's name off the old file: the link was then the
 * old file's only name, with a link count of 1 at an ordinary path, and a send
 * attached the old config, tokens included. `replaceByRename` empties the old
 * file when a name still holds it. The backups beside the config hold the same
 * tokens and are refused like the config itself.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readLocalMediaWithinRoots } from "../media/local-media-read.js";
import { createAgentProtectedPathPolicy } from "./agent-protected-path.js";
import { replaceByRename, replaceByRenameSync } from "./replace-by-rename.js";

const OLD_BYTES = "the old config bytes";
const NEW_BYTES = "the new config bytes";
const LIMIT = 1024 * 1024;

let dir = "";
let state = "";
let store = "";
let tmp = "";
let workspace = "";
let link = "";

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "replace-by-rename-")));
  state = path.join(dir, "state");
  vi.stubEnv("PLAYER_ONE_STATE_DIR", state);
  store = path.join(state, "1p.json");
  tmp = path.join(state, "1p.json.123.tmp");
  workspace = path.join(dir, "workspace");
  link = path.join(workspace, "drafts", "notes.json");
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.writeFileSync(store, OLD_BYTES, { mode: 0o600 });
  fs.writeFileSync(tmp, NEW_BYTES, { mode: 0o600 });
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

function sendOutcome(filePath: string): Promise<string> {
  return readLocalMediaWithinRoots({ filePath, localRoots: [workspace], maxBytes: LIMIT }).then(
    (bytes) => `sent ${bytes.length} bytes: ${bytes.toString("utf8")}`,
    (error: Error) => `refused: ${error.message}`,
  );
}

// Hard links and the modes below are POSIX; the emptying is off on Windows.
describe.skipIf(process.platform === "win32")("a hard link to the config after a rewrite", () => {
  it.each([
    ["sync", async () => replaceByRenameSync(tmp, store)],
    ["async", () => replaceByRename(tmp, store)],
  ])("holds nothing, so a send of it carries nothing (%s)", async (_form, replace) => {
    fs.linkSync(store, link);
    expect(await sendOutcome(link)).toMatch(/^refused: .*hardlinked/u);

    await replace();

    expect(fs.readFileSync(store, "utf8")).toBe(NEW_BYTES);
    expect(fs.statSync(link).nlink).toBe(1);
    expect(fs.readFileSync(link, "utf8")).toBe("");
    expect(await sendOutcome(link)).toBe("sent 0 bytes: ");
  });

  it("empties a link made between the hold and the rename", async () => {
    await replaceByRename(tmp, store, async (from, to) => {
      fs.linkSync(to, link);
      await fs.promises.rename(from, to);
    });
    expect(fs.readFileSync(store, "utf8")).toBe(NEW_BYTES);
    expect(fs.readFileSync(link, "utf8")).toBe("");
  });

  // A mode of 444 is emptied through the descriptor's reopen, which is Linux's.
  it.each([0o000, ...(process.platform === "linux" ? [0o444] : [])])(
    "empties a link whose mode was changed to %o through it",
    (mode) => {
      fs.linkSync(store, link);
      fs.chmodSync(link, mode);
      replaceByRenameSync(tmp, store);
      fs.chmodSync(link, 0o600);
      expect(fs.readFileSync(link, "utf8")).toBe("");
      expect(fs.readFileSync(store, "utf8")).toBe(NEW_BYTES);
    },
  );

  it("renames with the caller's synchronous rename when a link is there before", async () => {
    fs.linkSync(store, link);
    const calls: string[] = [];
    await replaceByRename(
      tmp,
      store,
      async () => {
        calls.push("async");
      },
      (from, to) => {
        calls.push("sync");
        fs.renameSync(from, to);
      },
    );
    expect(calls).toEqual(["sync"]);
    expect(fs.readFileSync(link, "utf8")).toBe("");
  });

  it("empties every one of several links", () => {
    const second = path.join(workspace, "second.json");
    fs.linkSync(store, link);
    fs.linkSync(store, second);
    replaceByRenameSync(tmp, store);
    expect(fs.readFileSync(link, "utf8")).toBe("");
    expect(fs.readFileSync(second, "utf8")).toBe("");
  });

  it("does not empty the config when the temp file is already a link to it", () => {
    // POSIX rename between two names of one file does nothing: the config is
    // still the held file and must keep its bytes.
    fs.rmSync(tmp);
    fs.linkSync(store, tmp);
    replaceByRenameSync(tmp, store);
    expect(fs.readFileSync(store, "utf8")).toBe(OLD_BYTES);
  });

  it("leaves the old file whole when no other name holds it", () => {
    // A reader that opened the config before the rewrite keeps reading the
    // bytes it opened: nothing is truncated without a stray link.
    const reader = fs.openSync(store, "r");
    try {
      replaceByRenameSync(tmp, store);
      const buffer = Buffer.alloc(64);
      const read = fs.readSync(reader, buffer, 0, buffer.length, 0);
      expect(buffer.subarray(0, read).toString("utf8")).toBe(OLD_BYTES);
    } finally {
      fs.closeSync(reader);
    }
    expect(fs.readFileSync(store, "utf8")).toBe(NEW_BYTES);
  });

  it("truncates nothing when the rename fails", () => {
    fs.linkSync(store, link);
    expect(() =>
      replaceByRenameSync(tmp, store, () => {
        throw Object.assign(new Error("rename refused"), { code: "EXDEV" });
      }),
    ).toThrow("rename refused");
    expect(fs.readFileSync(store, "utf8")).toBe(OLD_BYTES);
    expect(fs.statSync(store).nlink).toBe(2);
  });

  it("replaces a symlink as a name and leaves the file it pointed at alone", () => {
    const elsewhere = path.join(dir, "operator-notes.txt");
    fs.writeFileSync(elsewhere, "the operator's own file");
    fs.linkSync(elsewhere, path.join(dir, "operator-notes-copy.txt"));
    fs.rmSync(store);
    fs.symlinkSync(elsewhere, store);

    replaceByRenameSync(tmp, store);

    expect(fs.lstatSync(store).isFile()).toBe(true);
    expect(fs.readFileSync(store, "utf8")).toBe(NEW_BYTES);
    expect(fs.readFileSync(elsewhere, "utf8")).toBe("the operator's own file");
  });
});

// The alias and symlinked-config cases make symlinks, which Windows restricts.
describe.skipIf(process.platform === "win32")("the config's backups beside it", () => {
  const policy = () => createAgentProtectedPathPolicy({ env: { PLAYER_ONE_STATE_DIR: state }, homedir: () => dir });

  it.each([
    "1p.json.bak",
    "1p.json.bak.3",
    "1p.json.good.2026-08-19",
    "1p.json.broken.2026-11-18T00-00-00Z",
    ".1p.json.previous.42.abc.tmp",
  ])("refuses a read of %s", async (name) => {
    const backup = path.join(state, name);
    fs.writeFileSync(backup, OLD_BYTES);
    await expect(policy().readFile({ path: backup, operation: "read" })).rejects.toThrow(/blocked/u);
  });

  it.each(["player-one-agents-backup.json", "player-one-agents-backup.json.pending"])(
    "refuses a read of the agents backup %s",
    async (name) => {
      const backup = path.join(state, name);
      fs.writeFileSync(backup, OLD_BYTES);
      await expect(policy().readFile({ path: backup, operation: "read" })).rejects.toThrow(/blocked/u);
    },
  );

  it("refuses planting a backup for recovery to restore", async () => {
    await expect(
      policy().writeFile({ path: path.join(state, "1p.json.bak.4"), operation: "write", data: "{}" }),
    ).rejects.toThrow(/blocked/u);
    expect(fs.existsSync(path.join(state, "1p.json.bak.4"))).toBe(false);
  });

  it("refuses a backup read through a link into the state directory", async () => {
    fs.writeFileSync(path.join(state, "1p.json.bak"), OLD_BYTES);
    fs.symlinkSync(state, path.join(workspace, "state-alias"));
    await expect(
      policy().readFile({ path: path.join(workspace, "state-alias", "1p.json.bak"), operation: "read" }),
    ).rejects.toThrow(/blocked/u);
  });

  it("refuses the copies beside a symlinked config's real file", async () => {
    const realDir = path.join(dir, "real");
    fs.mkdirSync(realDir);
    fs.renameSync(store, path.join(realDir, "real.json"));
    fs.symlinkSync(path.join(realDir, "real.json"), store);
    for (const name of ["real.json.bak", ".real.json.previous.1.abc.tmp"]) {
      const copy = path.join(realDir, name);
      fs.writeFileSync(copy, OLD_BYTES);
      await expect(policy().readFile({ path: copy, operation: "read" })).rejects.toThrow(/blocked/u);
    }
  });

  it.each([path.join("state", "1p.jsonish.txt"), path.join("workspace", "1p.json.bak")])(
    "still reads %s, which is not one of the config's copies",
    async (relative) => {
      const other = path.join(dir, relative);
      fs.mkdirSync(path.dirname(other), { recursive: true });
      fs.writeFileSync(other, "not the config");
      const bytes = await policy().readFile({ path: other, operation: "read" });
      expect(bytes.toString("utf8")).toBe("not the config");
    },
  );
});
