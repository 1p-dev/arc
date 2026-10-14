import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The one-time sweep that takes old prompt captures out of customers'
 * workspaces (#730).
 *
 * This deletes files in directories customers own, on every tenant, unattended,
 * so the tests are written around the ways it could do harm rather than around
 * the happy path:
 *
 *  - a `captures` SYMLINK is never followed and never removed;
 *  - a `captures` directory holding anything else keeps that something else,
 *    and keeps the directory;
 *  - a NESTED `sub/captures/` is customer content and is never touched;
 *  - the two home spellings of one workspace are one directory, visited once;
 *  - a workspace over a ceiling, or holding an oversized or unparseable
 *    candidate, is left exactly as it is while its neighbours are still swept;
 *  - the INSTANCE past a ceiling still refuses the whole run;
 *  - either way no marker is written, so a later boot counts again;
 *  - the marker is written only after a pass that covered every workspace, and
 *    a second boot then does nothing.
 *
 * The workspace registry is doubled at the runtime module (`workspaces/manager`),
 * which is where the sweep imports it from; everything else -- the filesystem,
 * the agent roster read through the real config, the marker -- is real.
 */

const registry = vi.hoisted(() => ({
  workspaceList: vi.fn(async () => [] as Array<{ localPath: string }>),
}));

vi.mock("../../runtime/src/workspaces/manager.js", () => ({
  workspaceList: registry.workspaceList,
}));

import {
  DEFAULT_CEILINGS,
  LEGACY_CAPTURES_DIRNAME,
  LEGACY_CAPTURE_FILENAME,
  MAX_BYTES_PER_WORKSPACE,
  MAX_BYTES_TOTAL,
  MAX_CANDIDATE_BYTES,
  MAX_FILES_PER_WORKSPACE,
  MAX_FILES_TOTAL,
  promptCaptureCleanupMarkerPath,
  runPromptCaptureCleanup,
  type CleanupCeilings,
} from "../../runtime/src/workspaces/prompt-capture-cleanup.js";

let stateDir: string;
let mainWorkspace: string;
const savedEnv = new Map<string, string | undefined>();

function hashName(seed: string): string {
  return seed
    .padEnd(32, "0")
    .slice(0, 32)
    .replace(/[^0-9a-f]/g, "a");
}

/** A capture file with the shape and the name the old writer produced. */
function writeCapture(dir: string, name: string, body?: unknown): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(
    file,
    JSON.stringify(
      body ?? {
        systemPrompt: "you are a helpful agent",
        userPrompt: "hello",
        sessionKey: `agent:main:${name}`,
        capturedAt: 1_700_000_000_000,
        tools: [],
      },
    ),
    "utf-8",
  );
  return file;
}

/** A workspace with `captures/<n files>` and the agent-level latest file. */
function seedWorkspace(root: string, fileCount: number): string {
  fs.mkdirSync(root, { recursive: true });
  const capturesDir = path.join(root, LEGACY_CAPTURES_DIRNAME);
  for (let i = 0; i < fileCount; i += 1) {
    writeCapture(capturesDir, `${hashName(`s${i}`)}.json`);
  }
  writeCapture(root, LEGACY_CAPTURE_FILENAME);
  return capturesDir;
}

function listAll(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      out.push(rel);
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), rel);
      }
    }
  };
  walk(root, "");
  return out.sort();
}

async function run(options: { dryRun?: boolean; ceilings?: Partial<CleanupCeilings> } = {}) {
  const logs: string[] = [];
  const result = await runPromptCaptureCleanup({
    mainWorkspace,
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    ...options,
  });
  return { result, logs };
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "capture-cleanup-"));
  mainWorkspace = path.join(stateDir, "workspaces", "main");
  fs.mkdirSync(mainWorkspace, { recursive: true });
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "HOME", "USERPROFILE"]) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  process.env.HOME = stateDir;
  process.env.USERPROFILE = stateDir;
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, `${JSON.stringify({ agents: { list: [] } })}\n`, "utf-8");
  registry.workspaceList.mockReset().mockResolvedValue([]);
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("what it removes", () => {
  it("removes exactly the two names at the workspace root, and the directory with them", async () => {
    const workspace = path.join(stateDir, "workspaces", "bay");
    seedWorkspace(workspace, 3);
    fs.writeFileSync(path.join(workspace, "notes.md"), "the customer's own file", "utf-8");
    registry.workspaceList.mockResolvedValue([{ localPath: workspace }]);

    const { result } = await run();

    expect(result.ran).toBe(true);
    expect(result.files).toBe(4); // three session captures plus the latest copy
    expect(result.bytes).toBeGreaterThan(0);
    expect(listAll(workspace)).toEqual(["notes.md"]);
  });

  it("never touches a captures directory nested anywhere else in the workspace", async () => {
    // A `captures/` folder deeper in a workspace is the customer's: photographs,
    // a project directory, anything. Only the ROOT one was ever ours.
    const workspace = path.join(stateDir, "workspaces", "bay");
    seedWorkspace(workspace, 1);
    const nested = path.join(workspace, "project", LEGACY_CAPTURES_DIRNAME);
    writeCapture(nested, `${hashName("deep")}.json`);
    fs.writeFileSync(path.join(workspace, "project", LEGACY_CAPTURE_FILENAME), "{}", "utf-8");
    registry.workspaceList.mockResolvedValue([{ localPath: workspace }]);

    await run();

    expect(fs.existsSync(path.join(nested, `${hashName("deep")}.json`))).toBe(true);
    expect(fs.existsSync(path.join(workspace, "project", LEGACY_CAPTURE_FILENAME))).toBe(true);
    expect(fs.existsSync(path.join(workspace, LEGACY_CAPTURES_DIRNAME))).toBe(false);
  });

  it("takes only the files it wrote, and keeps a directory that holds anything else", async () => {
    const workspace = path.join(stateDir, "workspaces", "bay");
    const capturesDir = seedWorkspace(workspace, 2);
    fs.writeFileSync(path.join(capturesDir, "README.md"), "why is this here", "utf-8");
    fs.mkdirSync(path.join(capturesDir, "subdir"), { recursive: true });
    fs.writeFileSync(path.join(capturesDir, "subdir", "thing.json"), "{}", "utf-8");
    fs.writeFileSync(path.join(capturesDir, "not-a-capture.json"), "{}", "utf-8");
    registry.workspaceList.mockResolvedValue([{ localPath: workspace }]);

    const { result, logs } = await run();

    expect(result.files).toBe(3); // two captures plus the latest copy
    expect(fs.readdirSync(capturesDir).sort()).toEqual(["README.md", "not-a-capture.json", "subdir"]);
    expect(logs.join("\n")).toContain("not ours, kept");
    // An ordinary skip is a permanent condition, not an unexplained pile: the
    // pass is complete and the marker goes, or every boot walks the registry
    // again forever. Only a pre-check skip withholds it.
    expect(result.precheckSkipped).toEqual([]);
    expect(fs.existsSync(promptCaptureCleanupMarkerPath(mainWorkspace))).toBe(true);
  });

  it("counts the files removed and the bytes freed, per workspace and in total", async () => {
    const one = path.join(stateDir, "workspaces", "one");
    const two = path.join(stateDir, "workspaces", "two");
    seedWorkspace(one, 2);
    seedWorkspace(two, 1);
    const expectedBytes = [one, two]
      .flatMap((root) => [
        ...fs
          .readdirSync(path.join(root, LEGACY_CAPTURES_DIRNAME))
          .map((name) => fs.statSync(path.join(root, LEGACY_CAPTURES_DIRNAME, name)).size),
        fs.statSync(path.join(root, LEGACY_CAPTURE_FILENAME)).size,
      ])
      .reduce((sum, size) => sum + size, 0);
    registry.workspaceList.mockResolvedValue([{ localPath: one }, { localPath: two }]);

    const { result, logs } = await run();

    expect(result.workspaces).toBe(2);
    expect(result.files).toBe(5);
    expect(result.bytes).toBe(expectedBytes);
    expect(logs.filter((line) => line.includes("removed"))).toHaveLength(3); // two workspaces plus the total
  });
});

describe("symlink safety", () => {
  it("never follows or removes a captures symlink, whatever it points at", async () => {
    const workspace = path.join(stateDir, "workspaces", "bay");
    fs.mkdirSync(workspace, { recursive: true });
    const elsewhere = path.join(stateDir, "somebody-elses");
    writeCapture(elsewhere, `${hashName("victim")}.json`);
    fs.symlinkSync(elsewhere, path.join(workspace, LEGACY_CAPTURES_DIRNAME), "dir");
    writeCapture(workspace, LEGACY_CAPTURE_FILENAME);
    registry.workspaceList.mockResolvedValue([{ localPath: workspace }]);

    const { result, logs } = await run();

    expect(fs.existsSync(path.join(elsewhere, `${hashName("victim")}.json`))).toBe(true);
    expect(fs.lstatSync(path.join(workspace, LEGACY_CAPTURES_DIRNAME)).isSymbolicLink()).toBe(true);
    expect(logs.join("\n")).toContain("a symlink, left alone");
    // CONTROL: the real file beside it still went, so the sweep did run.
    expect(result.files).toBe(1);
    expect(fs.existsSync(path.join(workspace, LEGACY_CAPTURE_FILENAME))).toBe(false);
  });

  it("leaves a symlinked capture file inside the directory alone", async () => {
    const workspace = path.join(stateDir, "workspaces", "bay");
    const capturesDir = seedWorkspace(workspace, 1);
    const target = writeCapture(path.join(stateDir, "elsewhere"), "target.json");
    fs.symlinkSync(target, path.join(capturesDir, `${hashName("link")}.json`));
    registry.workspaceList.mockResolvedValue([{ localPath: workspace }]);

    await run();

    expect(fs.existsSync(target)).toBe(true);
    expect(fs.lstatSync(path.join(capturesDir, `${hashName("link")}.json`)).isSymbolicLink()).toBe(true);
  });

  it("leaves a .prompt-capture.json symlink alone", async () => {
    const workspace = path.join(stateDir, "workspaces", "bay");
    fs.mkdirSync(workspace, { recursive: true });
    const target = writeCapture(path.join(stateDir, "elsewhere"), "target.json");
    fs.symlinkSync(target, path.join(workspace, LEGACY_CAPTURE_FILENAME));
    registry.workspaceList.mockResolvedValue([{ localPath: workspace }]);

    const { result, logs } = await run();

    expect(fs.existsSync(target)).toBe(true);
    expect(result.files).toBe(0);
    expect(logs.join("\n")).toContain("not a regular file, left alone");
  });
});

describe("path spellings", () => {
  it("visits one directory once however many spellings reach it", async () => {
    // `.easy` and the legacy `.openclaw` are one directory on a migrated
    // instance, and the registry and the agent roster both name workspaces.
    // Counting a workspace twice would double every number in the log and, with
    // a ceiling in play, could refuse a run that was fine.
    const real = path.join(stateDir, ".1p", "workspaces", "bay");
    seedWorkspace(real, 2);
    fs.mkdirSync(path.join(stateDir, ".1p"), { recursive: true });
    fs.symlinkSync(path.join(stateDir, ".1p", "workspaces"), path.join(stateDir, ".1p", "workspaces"), "dir");
    const otherSpelling = path.join(stateDir, ".1p", "workspaces", "bay");
    registry.workspaceList.mockResolvedValue([{ localPath: real }, { localPath: otherSpelling }]);

    const { result } = await run();

    expect(result.workspaces).toBe(1);
    expect(result.files).toBe(3);
  });

  it("skips a registered workspace that is not there, and says so", async () => {
    const gone = path.join(stateDir, "workspaces", "gone");
    const real = path.join(stateDir, "workspaces", "bay");
    seedWorkspace(real, 1);
    registry.workspaceList.mockResolvedValue([{ localPath: gone }, { localPath: real }]);

    const { result, logs } = await run();

    expect(logs.join("\n")).toContain("no such directory");
    expect(result.files).toBe(2);
  });

  it("sweeps a workspace the agent roster names even when the registry is empty", async () => {
    const workspace = path.join(stateDir, "workspaces", "ada");
    seedWorkspace(workspace, 1);
    fs.writeFileSync(
      process.env.PLAYER_ONE_CONFIG_PATH as string,
      `${JSON.stringify({ agents: { list: [{ id: "ada", name: "Ada", workspace }] } })}\n`,
      "utf-8",
    );
    registry.workspaceList.mockResolvedValue([]);

    const { result } = await run();

    expect(result.files).toBe(2);
  });
});

describe("the read-only pre-check", () => {
  it("skips the workspace over the ceiling and sweeps the one beside it", async () => {
    // The ceiling is driven from the parameter rather than by seeding a hundred
    // thousand files; the constants it defaults to are pinned below. This used
    // to refuse the whole run, which meant one pile nobody had counted kept
    // every other workspace's on disk as well.
    const big = path.join(stateDir, "workspaces", "big");
    const small = path.join(stateDir, "workspaces", "small");
    seedWorkspace(big, 4);
    seedWorkspace(small, 2);
    registry.workspaceList.mockResolvedValue([{ localPath: big }, { localPath: small }]);

    const { result, logs } = await run({ ceilings: { maxFilesPerWorkspace: 4 } });

    expect(result.ran).toBe(true);
    expect(logs.join("\n")).toContain("SKIPPED");
    expect(logs.join("\n")).toContain("holds 5 capture files, over the 4 ceiling");
    expect(logs.join("\n")).toContain(big);
    expect(result.precheckSkipped).toHaveLength(1);
    // The one over the ceiling is untouched, down to the agent-level copy.
    expect(fs.readdirSync(path.join(big, LEGACY_CAPTURES_DIRNAME))).toHaveLength(4);
    expect(fs.existsSync(path.join(big, LEGACY_CAPTURE_FILENAME))).toBe(true);
    // Its neighbour is swept, which is the whole point of the change.
    expect(result.files).toBe(3);
    expect(fs.existsSync(path.join(small, LEGACY_CAPTURES_DIRNAME))).toBe(false);
    expect(fs.existsSync(path.join(small, LEGACY_CAPTURE_FILENAME))).toBe(false);
  });

  it("writes no marker while any workspace was skipped, so a later boot counts again", async () => {
    // The marker is what would stop anyone looking at the skipped pile again.
    const big = path.join(stateDir, "workspaces", "big");
    const small = path.join(stateDir, "workspaces", "small");
    seedWorkspace(big, 4);
    seedWorkspace(small, 2);
    registry.workspaceList.mockResolvedValue([{ localPath: big }, { localPath: small }]);

    const first = await run({ ceilings: { maxFilesPerWorkspace: 4 } });
    expect(first.result.ran).toBe(true);
    expect(fs.existsSync(promptCaptureCleanupMarkerPath(mainWorkspace))).toBe(false);

    // A later boot, with the ceiling raised where an operator has looked and
    // decided the pile is genuine: the skipped workspace is reached after all.
    const second = await run();
    expect(second.result.reason).not.toBe("already_done");
    expect(second.result.files).toBe(5);
    expect(fs.existsSync(path.join(big, LEGACY_CAPTURES_DIRNAME))).toBe(false);
    expect(fs.existsSync(promptCaptureCleanupMarkerPath(mainWorkspace))).toBe(true);
  });

  it("refuses the WHOLE run on the instance total even when every workspace is small", async () => {
    // The instance total is the one fact that is about the instance rather than
    // about one directory, so it is still all-or-nothing.
    const one = path.join(stateDir, "workspaces", "one");
    const two = path.join(stateDir, "workspaces", "two");
    seedWorkspace(one, 2);
    seedWorkspace(two, 2);
    registry.workspaceList.mockResolvedValue([{ localPath: one }, { localPath: two }]);

    const { result, logs } = await run({ ceilings: { maxFilesTotal: 4 } });

    expect(result.ran).toBe(false);
    expect(result.reason).toBe("refused");
    expect(logs.join("\n")).toContain("REFUSED");
    expect(logs.join("\n")).toContain("across this instance");
    expect(fs.readdirSync(path.join(one, LEGACY_CAPTURES_DIRNAME))).toHaveLength(2);
    expect(fs.readdirSync(path.join(two, LEGACY_CAPTURES_DIRNAME))).toHaveLength(2);
    expect(fs.existsSync(path.join(one, LEGACY_CAPTURE_FILENAME))).toBe(true);
    expect(fs.existsSync(promptCaptureCleanupMarkerPath(mainWorkspace))).toBe(false);
  });

  it("keeps the ceilings at the numbers the fleet evidence justifies", () => {
    // Not a style assertion: these are what stand between an unattended sweep
    // and a pile nobody has explained. The 2026-09-14 census counted only the
    // workspaces Fold is attached to and so missed the passthrough ones, where
    // the real piles are: tenant-1a2b3c4e's held 17,992 captures and was growing by
    // about 24 an hour. The ceilings have to clear that with room to spare.
    expect(DEFAULT_CEILINGS.maxFilesPerWorkspace).toBe(MAX_FILES_PER_WORKSPACE);
    expect(MAX_FILES_PER_WORKSPACE).toBeGreaterThan(5 * 17_992);
    expect(MAX_FILES_PER_WORKSPACE).toBeLessThanOrEqual(250_000);
    expect(MAX_FILES_TOTAL).toBeGreaterThan(MAX_FILES_PER_WORKSPACE);
    expect(MAX_BYTES_PER_WORKSPACE).toBeGreaterThanOrEqual(2 * 1024 * 1024 * 1024);
    expect(MAX_BYTES_TOTAL).toBeGreaterThan(MAX_BYTES_PER_WORKSPACE);
    // A capture is 150 to 200 KB. The per-file bound has to be well above that
    // and well below anything that would look like a customer's data file.
    expect(MAX_CANDIDATE_BYTES).toBeGreaterThan(1024 * 1024);
    expect(MAX_CANDIDATE_BYTES).toBeLessThanOrEqual(16 * 1024 * 1024);
  });

  it("skips only the workspace holding a candidate far larger than a capture can be", async () => {
    const odd = path.join(stateDir, "workspaces", "odd");
    const good = path.join(stateDir, "workspaces", "good");
    const oddCaptures = seedWorkspace(odd, 1);
    seedWorkspace(good, 2);
    fs.writeFileSync(path.join(oddCaptures, `${hashName("huge")}.json`), Buffer.alloc(5 * 1024 * 1024, 0x20));
    registry.workspaceList.mockResolvedValue([{ localPath: odd }, { localPath: good }]);

    const { result, logs } = await run();

    expect(result.ran).toBe(true);
    expect(logs.join("\n")).toMatch(/larger than a capture can be/);
    expect(fs.readdirSync(oddCaptures)).toHaveLength(2);
    expect(fs.existsSync(path.join(odd, LEGACY_CAPTURE_FILENAME))).toBe(true);
    expect(result.files).toBe(3);
    expect(fs.existsSync(path.join(good, LEGACY_CAPTURES_DIRNAME))).toBe(false);
    expect(fs.existsSync(promptCaptureCleanupMarkerPath(mainWorkspace))).toBe(false);
  });

  it("skips only the workspace whose sampled candidate does not read like a capture", async () => {
    // The sample is drawn per workspace now. Drawn across the instance it could
    // fail on a file in one workspace with no way to say which one to leave.
    const odd = path.join(stateDir, "workspaces", "odd");
    const good = path.join(stateDir, "workspaces", "good");
    const oddCaptures = seedWorkspace(odd, 1);
    seedWorkspace(good, 2);
    fs.writeFileSync(path.join(oddCaptures, `${hashName("other")}.json`), JSON.stringify({ rows: [1, 2, 3] }), "utf-8");
    registry.workspaceList.mockResolvedValue([{ localPath: odd }, { localPath: good }]);

    const { result, logs } = await run();

    expect(result.ran).toBe(true);
    expect(logs.join("\n")).toContain("does not read like a prompt capture");
    expect(fs.readdirSync(oddCaptures)).toHaveLength(2);
    expect(result.files).toBe(3);
    expect(fs.existsSync(path.join(good, LEGACY_CAPTURES_DIRNAME))).toBe(false);
    expect(fs.existsSync(promptCaptureCleanupMarkerPath(mainWorkspace))).toBe(false);
  });

  it("CONTROL: the same workspace without the odd file is swept, so the refusals mean the check", async () => {
    const workspace = path.join(stateDir, "workspaces", "bay");
    seedWorkspace(workspace, 2);
    registry.workspaceList.mockResolvedValue([{ localPath: workspace }]);

    const { result } = await run();

    expect(result.ran).toBe(true);
    expect(result.files).toBe(3);
  });
});

describe("the marker", () => {
  it("is written after a pass that ran, and the next boot then does nothing", async () => {
    const workspace = path.join(stateDir, "workspaces", "bay");
    seedWorkspace(workspace, 1);
    registry.workspaceList.mockResolvedValue([{ localPath: workspace }]);

    const first = await run();
    expect(first.result.ran).toBe(true);
    expect(fs.existsSync(promptCaptureCleanupMarkerPath(mainWorkspace))).toBe(true);

    // A capture file appearing afterwards is not this sweep's business: the
    // writer cannot produce one any more, and a sweep that ran every boot would
    // walk every workspace of every tenant forever.
    seedWorkspace(workspace, 1);
    const second = await run();
    expect(second.result.ran).toBe(false);
    expect(second.result.reason).toBe("already_done");
    expect(fs.readdirSync(path.join(workspace, LEGACY_CAPTURES_DIRNAME))).toHaveLength(1);
  });

  it("is written even when there was nothing to remove", async () => {
    // "Nothing to do" is a completed pass. Leaving the marker off would make
    // every boot on a clean instance walk the whole registry again.
    registry.workspaceList.mockResolvedValue([{ localPath: mainWorkspace }]);
    const { result } = await run();
    expect(result.ran).toBe(true);
    expect(result.files).toBe(0);
    expect(fs.existsSync(promptCaptureCleanupMarkerPath(mainWorkspace))).toBe(true);
  });
});

describe("dry run", () => {
  it("logs what it would remove and removes nothing, and writes no marker", async () => {
    const workspace = path.join(stateDir, "workspaces", "bay");
    const capturesDir = seedWorkspace(workspace, 2);
    registry.workspaceList.mockResolvedValue([{ localPath: workspace }]);

    const { result, logs } = await run({ dryRun: true });

    expect(result.ran).toBe(true);
    expect(result.dryRun).toBe(true);
    expect(result.files).toBe(3);
    expect(logs.join("\n")).toContain("would remove");
    expect(fs.readdirSync(capturesDir)).toHaveLength(2);
    expect(fs.existsSync(path.join(workspace, LEGACY_CAPTURE_FILENAME))).toBe(true);
    expect(fs.existsSync(promptCaptureCleanupMarkerPath(mainWorkspace))).toBe(false);

    // CONTROL: the same fixture, not a dry run, is swept -- so "removed
    // nothing" above is the flag and not an unwritable directory.
    const real = await run();
    expect(real.result.files).toBe(3);
    expect(fs.existsSync(capturesDir)).toBe(false);
  });
});
