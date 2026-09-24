/**
 * Where the approvals file lives, and how it is written, now that it holds the
 * permission modes (planning/exec-approvals/agent-permission-modes.md,
 * section 7).
 *
 * - It sits under the config home like every other HOME-managed file
 *   (`canon/paths.ts`), not at a literal `~/.openclaw`: on a fresh `~/.easy`
 *   install the literal path created the old-named tree. A file that already
 *   exists at the other spelling is kept in use, never lost.
 * - It is written whole or not at all (a temp file renamed over it), so a
 *   crash mid-write cannot leave an empty file, which would read as "no mode"
 *   and quietly undo the migration.
 */

import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "./exec-approvals-test-helpers.js";

type ExecApprovalsModule = typeof import("./exec-approvals.js");

let approvals: ExecApprovalsModule;
const tempDirs: string[] = [];
const saved = { EASY_HOME: process.env.EASY_HOME, EASY_TEST_FAST: process.env.EASY_TEST_FAST };

function makeHome(): string {
  const dir = fs.realpathSync(makeTempDir());
  tempDirs.push(dir);
  return dir;
}

/** The environment of a real instance: no test fast path, this home. */
function instanceEnv(home: string): NodeJS.ProcessEnv {
  return { HOME: home, EASY_HOME: home };
}

beforeEach(async () => {
  vi.resetModules();
  approvals = await import("./exec-approvals.js");
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("where the approvals file lives", () => {
  it("is under ~/.easy on a fresh install, socket included", () => {
    const home = makeHome();
    const env = instanceEnv(home);

    expect(approvals.resolveExecApprovalsPath({ env })).toBe(path.join(home, ".easy", "exec-approvals.json"));
    expect(approvals.resolveExecApprovalsSocketPath({ env })).toBe(path.join(home, ".easy", "exec-approvals.sock"));
  });

  it("stays under ~/.openclaw on an install that has only the old tree", () => {
    const home = makeHome();
    fs.mkdirSync(path.join(home, ".openclaw"));

    expect(approvals.resolveExecApprovalsPath({ env: instanceEnv(home) })).toBe(
      path.join(home, ".openclaw", "exec-approvals.json"),
    );
  });

  it("follows ~/.easy when it is the migration's link onto ~/.openclaw, which is the same file", () => {
    const home = makeHome();
    fs.mkdirSync(path.join(home, ".openclaw"));
    fs.writeFileSync(path.join(home, ".openclaw", "exec-approvals.json"), "{}\n");
    fs.symlinkSync(path.join(home, ".openclaw"), path.join(home, ".easy"));

    const resolved = approvals.resolveExecApprovalsPath({ env: instanceEnv(home) });

    expect(fs.realpathSync(resolved)).toBe(path.join(home, ".openclaw", "exec-approvals.json"));
  });

  it("keeps reading a file that already exists at the other spelling", () => {
    // Two trees apart, and the file an older image or the node host left in
    // ~/.openclaw: that file holds the modes, so it stays in use rather than
    // being orphaned by a fresh one under the other spelling.
    const home = makeHome();
    fs.mkdirSync(path.join(home, ".easy"));
    fs.mkdirSync(path.join(home, ".openclaw"));
    fs.writeFileSync(path.join(home, ".openclaw", "exec-approvals.json"), "{}\n");

    expect(approvals.resolveExecApprovalsPath({ env: instanceEnv(home) })).toBe(
      path.join(home, ".openclaw", "exec-approvals.json"),
    );

    // And the other way round: a file written under ~/.easy before an old
    // tree appeared is still the one read.
    const other = makeHome();
    fs.mkdirSync(path.join(other, ".easy"));
    fs.writeFileSync(path.join(other, ".easy", "exec-approvals.json"), "{}\n");
    fs.mkdirSync(path.join(other, ".openclaw"));

    expect(approvals.resolveExecApprovalsPath({ env: instanceEnv(other) })).toBe(
      path.join(other, ".easy", "exec-approvals.json"),
    );
  });

  it("is where a save on a fresh install puts it, and creates no old-named tree", () => {
    const home = makeHome();
    process.env.EASY_HOME = home;
    delete process.env.EASY_TEST_FAST;

    approvals.saveExecApprovals({ version: 1, defaults: { mode: "most-things" }, agents: {} });

    expect(fs.existsSync(path.join(home, ".easy", "exec-approvals.json"))).toBe(true);
    expect(fs.existsSync(path.join(home, ".openclaw"))).toBe(false);
    expect(approvals.loadExecApprovals().defaults?.mode).toBe("most-things");
  });
});

describe("writing the approvals file", () => {
  it("writes a temp file beside it and renames it over, readable by its owner only", () => {
    const home = makeHome();
    process.env.EASY_HOME = home;
    const rename = vi.spyOn(fs, "renameSync");

    approvals.saveExecApprovals({ version: 1, defaults: { mode: "everything" }, agents: {} });

    const target = approvals.resolveExecApprovalsPath();
    expect(rename).toHaveBeenCalledTimes(1);
    const [from, to] = rename.mock.calls[0] ?? [];
    expect(to).toBe(target);
    expect(path.dirname(String(from))).toBe(path.dirname(target));
    expect(fs.existsSync(String(from))).toBe(false);
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
  });

  it("leaves the old file whole, and no temp file behind, when the write fails", () => {
    const home = makeHome();
    process.env.EASY_HOME = home;
    approvals.saveExecApprovals({ version: 1, defaults: { mode: "conservative" }, agents: {} });
    const target = approvals.resolveExecApprovalsPath();
    const before = fs.readFileSync(target, "utf8");

    // The disk fills halfway through: half the bytes land, then the write fails.
    const realWriteFileSync = fs.writeFileSync.bind(fs);
    vi.spyOn(fs, "writeFileSync").mockImplementation((file, data) => {
      realWriteFileSync(file, typeof data === "string" ? data.slice(0, 12) : "");
      throw new Error("disk full");
    });
    expect(() => approvals.saveExecApprovals({ version: 1, defaults: { mode: "everything" }, agents: {} })).toThrow(
      "disk full",
    );
    vi.restoreAllMocks();

    expect(fs.readFileSync(target, "utf8")).toBe(before);
    expect(fs.readdirSync(path.dirname(target)).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("writes through a symlinked file to its target rather than replacing the link", () => {
    const home = makeHome();
    process.env.EASY_HOME = home;
    const target = approvals.resolveExecApprovalsPath();
    const real = path.join(home, "kept-elsewhere.json");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(real, "{}\n");
    fs.symlinkSync(real, target);

    approvals.saveExecApprovals({ version: 1, defaults: { mode: "most-things" }, agents: {} });

    expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(real, "utf8")).defaults.mode).toBe("most-things");
  });
});
