import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import { resolveSelection } from "../../runtime/src/backup/deps.js";
import { safeStagingPath } from "../../runtime/src/backup/import.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "backup-deps-"));
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

describe("resolveSelection", () => {
  it("throws on an unknown selection key instead of silently dropping it", async () => {
    await expect(
      resolveSelection({ bogus: "all" } as Record<string, unknown>, false),
    ).rejects.toThrow(/unknown selection key/i);
  });

  it("returns [] for an empty selection", async () => {
    expect(await resolveSelection({}, true)).toEqual([]);
  });
});

describe("safeStagingPath (zip-slip / path containment guard)", () => {
  it("rejects parent traversal and absolute escapes", () => {
    const root = nodePath.join(tmpDir, "staging");
    expect(() => safeStagingPath(root, "../escape.txt")).toThrow(/escape/i);
    expect(() => safeStagingPath(root, "a/../../escape.txt")).toThrow(/escape/i);
    const outside = nodePath.join(tmpDir, "outside.txt");
    expect(() => safeStagingPath(root, outside)).toThrow(/escape/i);
  });

  it("accepts paths that stay inside the root", () => {
    const root = nodePath.join(tmpDir, "staging");
    expect(safeStagingPath(root, "agents/a/config.json")).toBe(
      nodePath.resolve(root, "agents/a/config.json"),
    );
  });
});
