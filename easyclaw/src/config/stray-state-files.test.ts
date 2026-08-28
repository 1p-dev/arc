import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EMPTY_DB_MIN_AGE_MS,
  formatStrayStateFilesReport,
  listStrayStateFiles,
} from "./stray-state-files.js";

/**
 * The stray-file listing on the two layouts, built from the footprints found
 * on mai (six empty databases at the config-home root) and on a k8s tenant
 * (same-named config copies and a sessions.db under the config home beside
 * the live files in the state dir; team-orchestration.db and plugin.db at
 * the state root).
 */

let root: string;
const NOW = Date.parse("2026-08-28T20:00:00Z");
const OLD = new Date(NOW - 2 * EMPTY_DB_MIN_AGE_MS);
const FRESH = new Date(NOW - 60_000);

function touch(filePath: string, content: string | Buffer, mtime: Date = OLD): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  fs.utimesSync(filePath, mtime, mtime);
  return filePath;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stray-state-files-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("bare metal: one root", () => {
  it("lists the old zero-byte databases at the root and leaves the live ones alone", () => {
    const home = path.join(root, ".openclaw");
    touch(path.join(home, "easy.db"), "live");
    touch(path.join(home, "sessions.db"), "live");
    touch(path.join(home, "openclaw.json"), "{}");
    touch(path.join(home, "openclaw.json.bak"), "{}");
    const core = touch(path.join(home, "core.db"), "");
    const gateway = touch(path.join(home, "gateway.db"), "");
    touch(path.join(home, "just-created.db"), "", FRESH);
    touch(path.join(home, "jobs", "orchestration.db"), "live");

    const findings = listStrayStateFiles({ stateDir: home, configHome: home, now: NOW });
    expect(findings.map((f) => [f.kind, f.path])).toEqual([
      ["empty-db-at-root", core],
      ["empty-db-at-root", gateway],
    ]);
  });

  it("names the orphan databases at the state root even when they carry bytes", () => {
    const home = path.join(root, ".openclaw");
    const orphan = touch(path.join(home, "team-orchestration.db"), "old rows");
    const empty = touch(path.join(home, "plugin.db"), "");
    const findings = listStrayStateFiles({ stateDir: home, configHome: home, now: NOW });
    expect(findings).toEqual([
      expect.objectContaining({ kind: "empty-db-at-root", path: empty, bytes: 0 }),
      expect.objectContaining({ kind: "orphan-db-at-state-root", path: orphan, bytes: 8 }),
    ]);
  });

  it("an all-clear tree reports nothing, and a missing root is not an error", () => {
    const home = path.join(root, ".openclaw");
    touch(path.join(home, "easy.db"), "live");
    expect(listStrayStateFiles({ stateDir: home, configHome: home, now: NOW })).toEqual([]);
    expect(
      listStrayStateFiles({
        stateDir: path.join(root, "nope"),
        configHome: path.join(root, "nope"),
      }),
    ).toEqual([]);
  });
});

describe("k8s: the state dir and the config home are separate mounts", () => {
  it("flags regular config copies and their ring, and a state database, under the config home", () => {
    const stateDir = path.join(root, "data", "state");
    const home = path.join(root, "home", "node", ".openclaw");
    touch(path.join(stateDir, "openclaw.json"), "{}");
    touch(path.join(stateDir, "openclaw.json.bak"), "{}");
    touch(path.join(stateDir, "sessions.db"), "live");
    const copy = touch(path.join(home, "openclaw.json"), "{}");
    const bak1 = touch(path.join(home, "openclaw.json.bak.1"), "{}");
    const broken = touch(path.join(home, "openclaw.json.broken.2026-06-01"), "{");
    const staleDb = touch(path.join(home, "sessions.db"), "stale");
    touch(path.join(home, "workspaces", "bay", "notes.md"), "keep");
    touch(path.join(home, "custom-skills", "x", "SKILL.md"), "keep");

    const findings = listStrayStateFiles({ stateDir, configHome: home, now: NOW });
    expect(findings.map((f) => [f.kind, f.path])).toEqual([
      ["config-copy-at-config-home", copy],
      ["config-copy-at-config-home", bak1],
      ["config-copy-at-config-home", broken],
      ["state-db-at-config-home", staleDb],
    ]);
    expect(findings[0]?.reason).toContain(path.join(stateDir, "openclaw.json"));
  });

  it("a symlink from the config home to the live config is the intended bridge, not a stray", () => {
    const stateDir = path.join(root, "data", "state");
    const home = path.join(root, "home", "node", ".openclaw");
    const live = touch(path.join(stateDir, "openclaw.json"), "{}");
    fs.mkdirSync(home, { recursive: true });
    fs.symlinkSync(live, path.join(home, "openclaw.json"));
    expect(listStrayStateFiles({ stateDir, configHome: home, now: NOW })).toEqual([]);
  });

  it("the state root's own ring and live databases are never flagged", () => {
    const stateDir = path.join(root, "data", "state");
    const home = path.join(root, "home", "node", ".openclaw");
    fs.mkdirSync(home, { recursive: true });
    touch(path.join(stateDir, "openclaw.json"), "{}");
    for (const name of [
      "openclaw.json.bak",
      "openclaw.json.bak.1",
      "openclaw.json.good.1",
      "openclaw.json.broken.1",
    ]) {
      touch(path.join(stateDir, name), "{}");
    }
    touch(path.join(stateDir, "easy.db"), "live");
    touch(path.join(stateDir, "sessions.db"), "live");
    expect(listStrayStateFiles({ stateDir, configHome: home, now: NOW })).toEqual([]);
  });

  it("resolves both roots from the environment when none are given", () => {
    const stateDir = path.join(root, "data", "state");
    const home = path.join(root, "home", "node");
    const copy = touch(path.join(home, ".openclaw", "openclaw.json"), "{}");
    fs.mkdirSync(stateDir, { recursive: true });
    const findings = listStrayStateFiles({
      env: { HOME: home, OPENCLAW_STATE_DIR: stateDir } as NodeJS.ProcessEnv,
      now: NOW,
    });
    expect(findings.map((f) => f.path)).toEqual([copy]);
  });
});

describe("the report", () => {
  it("is one all-clear line, or a header plus one line per finding", () => {
    expect(formatStrayStateFilesReport([])).toMatch(/^No stray state files/);
    const report = formatStrayStateFilesReport([
      { kind: "empty-db-at-root", path: "/x/core.db", bytes: 0, reason: "why" },
      { kind: "orphan-db-at-state-root", path: "/x/plugin.db", bytes: 12, reason: "because" },
    ]);
    const lines = report.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("2 stray state file(s)");
    expect(lines[0]).toContain("nothing was changed");
    expect(lines[1]).toContain("empty-db-at-root  /x/core.db  (0 bytes) -- why");
    expect(lines[2]).toContain("orphan-db-at-state-root  /x/plugin.db  (12 bytes) -- because");
  });
});
