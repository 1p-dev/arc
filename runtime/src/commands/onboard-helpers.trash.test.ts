import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAYER_ONE_STATE_DIR_ENV } from "../canon/env-names.js";

/**
 * `agents delete` moves the agent's workspace, state and transcripts out of the
 * way with `moveToTrash`, which shelled out to the desktop `trash` command. No
 * container image carries one, so on a deployed instance every one of those
 * moves failed, the failure was logged as a note to delete by hand, and the
 * directories stayed exactly where they were (#77a).
 *
 * The binary is absent in every test here -- that is the deployed case -- and
 * the fallback is proved against a real temp state dir.
 */

const mocks = vi.hoisted(() => ({
  runCommandWithTimeout: vi.fn(),
}));

vi.mock("../process/exec.js", () => ({
  runCommandWithTimeout: mocks.runCommandWithTimeout,
}));

import { moveToTrash } from "./onboard-helpers.js";

let stateDir = "";
let scratch = "";
const previous: Record<string, string | undefined> = {};
const logged: string[] = [];
const runtime = { log: (line: string) => logged.push(line) } as never;

function trashEntries(): string[] {
  try {
    return fs.readdirSync(path.join(stateDir, ".trash")).toSorted();
  } catch {
    return [];
  }
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-trash-"));
  stateDir = path.join(scratch, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  for (const name of [PLAYER_ONE_STATE_DIR_ENV.easy, PLAYER_ONE_STATE_DIR_ENV.legacy]) {
    previous[name] = process.env[name];
    delete process.env[name];
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  logged.length = 0;
  // What a missing binary does: spawn fails, the promise rejects.
  mocks.runCommandWithTimeout.mockRejectedValue(new Error("spawn trash ENOENT"));
});

afterEach(() => {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  fs.rmSync(scratch, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe("moveToTrash without a trash binary", () => {
  it("moves the directory into the state dir's own trash instead of leaving it", async () => {
    const workspace = path.join(scratch, "workspaces", "ada");
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, "notes.md"), "keep me", "utf-8");

    await moveToTrash(workspace, runtime);

    expect(fs.existsSync(workspace)).toBe(false);
    const entries = trashEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatch(/^ada-\d+/);
    // A move, not a delete: the contents are still there to be fetched back.
    expect(fs.readFileSync(path.join(stateDir, ".trash", entries[0], "notes.md"), "utf-8")).toBe("keep me");
    expect(logged.join("\n")).toContain("Moved to Trash");
    expect(logged.join("\n")).not.toContain("manual delete");
  });

  it("keeps two deletes of the same name apart", async () => {
    for (const round of ["one", "two"]) {
      const agentDir = path.join(scratch, round, "ada");
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(path.join(agentDir, "agent.json"), round, "utf-8");
      await moveToTrash(agentDir, runtime);
    }

    const entries = trashEntries();
    expect(entries).toHaveLength(2);
    expect(new Set(entries).size).toBe(2);
  });

  it("never removes anything it cannot move", async () => {
    const workspace = path.join(scratch, "workspaces", "ada");
    fs.mkdirSync(workspace, { recursive: true });
    // A state dir that cannot be created at all: the fallback has nowhere to go.
    process.env.PLAYER_ONE_STATE_DIR = path.join(workspace, "notes.md", "state");
    fs.writeFileSync(path.join(workspace, "notes.md"), "keep me", "utf-8");

    await moveToTrash(workspace, runtime);

    expect(fs.existsSync(workspace)).toBe(true);
    expect(logged.join("\n")).toContain("manual delete");
  });

  it("is a no-op for a path that is not there", async () => {
    await moveToTrash(path.join(scratch, "gone"), runtime);

    expect(trashEntries()).toEqual([]);
    expect(logged).toEqual([]);
  });

  // The control: when the binary IS there and succeeds, nothing else happens.
  it("leaves the work to the trash command when there is one", async () => {
    mocks.runCommandWithTimeout.mockResolvedValue({
      stdout: "",
      stderr: "",
      code: 0,
      signal: null,
      killed: false,
    });
    const workspace = path.join(scratch, "workspaces", "ada");
    fs.mkdirSync(workspace, { recursive: true });

    await moveToTrash(workspace, runtime);

    expect(mocks.runCommandWithTimeout).toHaveBeenCalledWith(["trash", workspace], { timeoutMs: 5000 });
    expect(trashEntries()).toEqual([]);
  });
});
