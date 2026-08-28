import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  checkUpdateGate,
  clearUpdateGate,
  listPendingUpdateVersions,
  resolveShippedUpdatesDir,
  readUpdateStatus,
  seedUpdateDbIfMissing,
  updateDbPath,
} from "../../plugin/src/update-gate.js";

let tmpDir: string;
let shippedUpdatesDir: string;
let hadShippedUpdatesDir = false;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "update-gate-"));
  shippedUpdatesDir = resolveShippedUpdatesDir();
  hadShippedUpdatesDir = fs.existsSync(shippedUpdatesDir);
});

afterEach(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  if (!hadShippedUpdatesDir) {
    try { fs.rmSync(shippedUpdatesDir, { recursive: true, force: true }); } catch {}
  } else {
    try { fs.rmSync(path.join(shippedUpdatesDir, "2099"), { recursive: true, force: true }); } catch {}
  }
});

function readDb() {
  return JSON.parse(fs.readFileSync(updateDbPath(tmpDir), "utf-8"));
}

describe("checkUpdateGate", () => {
  it("seeds a missing update-db.json without running the pending-update check", async () => {
    fs.mkdirSync(path.join(shippedUpdatesDir, "2099"), { recursive: true });
    fs.writeFileSync(path.join(shippedUpdatesDir, "2099", "0.2.18.md"), "test update\n");

    const result = await seedUpdateDbIfMissing({
      mainWorkspace: tmpDir,
      currentVersion: "0.2.19",
      logger: { info() {}, warn() {} },
    });

    expect(result).toEqual({ action: "seeded", lastVersion: "0.2.19" });
    expect(readDb().lastVersion).toBe("0.2.19");
  });

  it("seeds a missing update-db.json at the current version on first install", async () => {
    const result = await checkUpdateGate({
      mainWorkspace: tmpDir,
      currentVersion: "0.2.19",
      logger: { info() {}, warn() {} },
    });

    expect(result).toEqual({ action: "seeded", lastVersion: "0.2.19" });
    expect(readDb().lastVersion).toBe("0.2.19");

    const status = await readUpdateStatus({
      mainWorkspace: tmpDir,
      currentVersion: "0.2.19",
    });
    expect(status.pending).toBe(false);
    expect(status.lastVersion).toBe("0.2.19");
  });

  it("still reports pending updates when an existing db is behind shipped notes", async () => {
    fs.mkdirSync(path.join(shippedUpdatesDir, "2099"), { recursive: true });
    fs.writeFileSync(path.join(shippedUpdatesDir, "2099", "0.2.18.md"), "test update\n");
    fs.mkdirSync(path.dirname(updateDbPath(tmpDir)), { recursive: true });
    fs.writeFileSync(
      updateDbPath(tmpDir),
      JSON.stringify({ lastVersion: "0.1.4", updatedAt: "2026-05-01T00:00:00.000Z" }),
    );

    const result = await checkUpdateGate({
      mainWorkspace: tmpDir,
      currentVersion: "0.2.18",
      logger: { info() {}, warn() {} },
    });

    expect(result.action).toBe("pending");
    if (result.action === "pending") {
      expect(result.lastVersion).toBe("0.1.4");
      expect(result.pendingVersions).toContain("0.2.18");
    }
    expect(readDb().lastVersion).toBe("0.1.4");
  });
});

describe("clearUpdateGate non-decrease", () => {
  it("writes the target version when no db exists", async () => {
    const result = await clearUpdateGate({
      mainWorkspace: tmpDir,
      currentVersion: "0.2.19",
      clearedReason: "walkthrough-complete-0.1.4-to-0.2.19",
    });
    expect(result.lastVersion).toBe("0.2.19");
    expect(result.preservedExisting).toBe(false);
    expect(readDb().lastVersion).toBe("0.2.19");
    expect(readDb().clearedReason).toBe("walkthrough-complete-0.1.4-to-0.2.19");
    expect(readDb().clearedOutcome).toBe("complete");
  });

  it("records a partial terminal result while still advancing the gate", async () => {
    fs.mkdirSync(path.dirname(updateDbPath(tmpDir)), { recursive: true });
    fs.writeFileSync(
      updateDbPath(tmpDir),
      JSON.stringify({ lastVersion: "0.1.4", updatedAt: "2026-05-01T00:00:00.000Z" }),
    );

    const result = await clearUpdateGate({
      mainWorkspace: tmpDir,
      currentVersion: "0.2.19",
      clearedReason: "auto-partial-0.1.4-to-0.2.19-provider-unavailable",
      outcome: "partial",
    });

    expect(result).toMatchObject({ lastVersion: "0.2.19", outcome: "partial" });
    expect(readDb()).toMatchObject({
      lastVersion: "0.2.19",
      clearedOutcome: "partial",
      clearedReason: "auto-partial-0.1.4-to-0.2.19-provider-unavailable",
    });
  });

  it("advances when existing db is older than the target", async () => {
    fs.mkdirSync(path.dirname(updateDbPath(tmpDir)), { recursive: true });
    fs.writeFileSync(
      updateDbPath(tmpDir),
      JSON.stringify({ lastVersion: "0.1.4", updatedAt: "2026-05-01T00:00:00.000Z" }),
    );

    const result = await clearUpdateGate({
      mainWorkspace: tmpDir,
      currentVersion: "0.2.19",
    });

    expect(result.lastVersion).toBe("0.2.19");
    expect(result.preservedExisting).toBe(false);
    expect(readDb().lastVersion).toBe("0.2.19");
  });

  it("preserves the existing version when it is higher than the target (Mode 3 rerun on caught-up host)", async () => {
    fs.mkdirSync(path.dirname(updateDbPath(tmpDir)), { recursive: true });
    fs.writeFileSync(
      updateDbPath(tmpDir),
      JSON.stringify({ lastVersion: "0.2.19", updatedAt: "2026-05-01T00:00:00.000Z" }),
    );

    // Mode 3 rerun: agent walked 0.1.8 on a host that's actually at 0.2.19.
    // currentVersion is the running plugin build, which is what clearUpdateGate
    // would have written -- but here it's lower than the existing marker.
    const result = await clearUpdateGate({
      mainWorkspace: tmpDir,
      currentVersion: "0.1.8",
      clearedReason: "rerun-complete-0.1.8",
    });

    expect(result.lastVersion).toBe("0.2.19");
    expect(result.preservedExisting).toBe(true);
    expect(readDb().lastVersion).toBe("0.2.19");
    expect(readDb().clearedReason).toBe("rerun-complete-0.1.8");
  });

  it("treats equal versions as a no-decrease no-op (no preservation flag)", async () => {
    fs.mkdirSync(path.dirname(updateDbPath(tmpDir)), { recursive: true });
    fs.writeFileSync(
      updateDbPath(tmpDir),
      JSON.stringify({ lastVersion: "0.2.19", updatedAt: "2026-05-01T00:00:00.000Z" }),
    );

    const result = await clearUpdateGate({
      mainWorkspace: tmpDir,
      currentVersion: "0.2.19",
    });

    expect(result.lastVersion).toBe("0.2.19");
    expect(result.preservedExisting).toBe(false);
    expect(readDb().lastVersion).toBe("0.2.19");
  });

  it("refreshes updatedAt even when the version did not change", async () => {
    fs.mkdirSync(path.dirname(updateDbPath(tmpDir)), { recursive: true });
    const stale = "2026-01-01T00:00:00.000Z";
    fs.writeFileSync(
      updateDbPath(tmpDir),
      JSON.stringify({ lastVersion: "0.2.19", updatedAt: stale }),
    );

    await clearUpdateGate({
      mainWorkspace: tmpDir,
      currentVersion: "0.1.8",
    });

    expect(readDb().updatedAt).not.toBe(stale);
  });
});

/**
 * The version window decides whether an operator ever sees a release note, and
 * both of its bounds are load-bearing: the lower one stops a note being walked
 * through twice, the upper one stops notes for a release this build has not
 * reached from firing the gate early. A single "includes a newer note" test
 * passes just as happily against code with no bounds at all, so each bound is
 * pinned with the pair that constrains it.
 */
describe("listPendingUpdateVersions version window", () => {
  function shipNote(version: string): void {
    fs.mkdirSync(path.join(shippedUpdatesDir, "2099"), { recursive: true });
    fs.writeFileSync(path.join(shippedUpdatesDir, "2099", `${version}.md`), `notes for ${version}\n`);
  }

  it("includes a note strictly newer than lastVersion", async () => {
    shipNote("0.2.18");
    await expect(listPendingUpdateVersions("0.2.17", "0.2.19")).resolves.toEqual(["0.2.18"]);
  });

  it("excludes a note equal to lastVersion (the lower bound is exclusive)", async () => {
    shipNote("0.2.18");
    await expect(listPendingUpdateVersions("0.2.18", "0.2.19")).resolves.toEqual([]);
  });

  it("includes a note equal to currentVersion (the upper bound is inclusive)", async () => {
    shipNote("0.2.19");
    await expect(listPendingUpdateVersions("0.2.17", "0.2.19")).resolves.toEqual(["0.2.19"]);
  });

  it("excludes a note newer than currentVersion (notes shipped ahead of the build)", async () => {
    shipNote("0.3.0");
    await expect(listPendingUpdateVersions("0.2.17", "0.2.19")).resolves.toEqual([]);
  });

  it("orders by semver, not by the order the filenames are read", async () => {
    shipNote("0.2.9");
    shipNote("0.2.10");
    shipNote("0.2.2");
    await expect(listPendingUpdateVersions("0.2.1", "0.2.19")).resolves.toEqual([
      "0.2.2",
      "0.2.9",
      "0.2.10",
    ]);
  });

  it("skips names that are not version-shaped and files that are not markdown", async () => {
    shipNote("0.2.18");
    fs.writeFileSync(path.join(shippedUpdatesDir, "2099", "README.md"), "not a version\n");
    fs.writeFileSync(path.join(shippedUpdatesDir, "2099", "0.2.17.txt"), "not markdown\n");
    await expect(listPendingUpdateVersions("0.2.1", "0.2.19")).resolves.toEqual(["0.2.18"]);
  });

  it("treats an absent shipped directory as no pending updates, never an error", async () => {
    // Asserted rather than assumed: on a checkout that ships the directory this
    // fails and says so, instead of passing without exercising the ENOENT path.
    expect(fs.existsSync(shippedUpdatesDir)).toBe(false);
    await expect(listPendingUpdateVersions("0.0.1", "9.9.9")).resolves.toEqual([]);
  });
});

/**
 * The resolver walks `..` from the module's own runtime location, so the notes
 * are only ever found when the module sits one level below the directory the
 * deploy copies them into (Dockerfile: `COPY updates
 * /app/team-orchestration/version-updates`, next to the bundle at
 * `/app/team-orchestration/dist/`). Nothing else asserts that adjacency, and
 * losing it is silent: the gate finds zero notes, auto-clears, and no operator
 * ever sees a release note again.
 */
describe("resolveShippedUpdatesDir deploy shape", () => {
  it("resolves version-updates beside the plugin manifest, not inside the source tree", () => {
    const dir = resolveShippedUpdatesDir();
    expect(path.basename(dir)).toBe("version-updates");
    expect(fs.existsSync(path.join(path.dirname(dir), "openclaw.plugin.json"))).toBe(true);
  });
});
