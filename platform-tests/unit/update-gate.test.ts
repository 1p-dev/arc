import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  checkUpdateGate,
  clearUpdateGate,
  listPendingUpdateVersions,
  readUpdateStatus,
  seedUpdateDbIfMissing,
  skipUpdateGate,
  updateDbPath,
} from "../../runtime/src/update-gate/index.js";
// The gate is runtime-owned and so is resolving the shipped notes (chunk 23);
// the notes ship as a runtime asset since ruling R4.
import { playerOneShippedUpdatesDirCandidates } from "../../runtime/src/update-gate/shipped-updates-dir.js";
import { resolvePlayerOnePackageRootSync } from "../../runtime/src/infra/player-one-root.js";

let tmpDir: string;
// Private per test: the gate takes this directory as an argument, so nothing
// here depends on what this checkout happens to ship.
let shippedUpdatesDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "update-gate-"));
  shippedUpdatesDir = fs.mkdtempSync(path.join(os.tmpdir(), "update-gate-notes-"));
});

afterEach(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(shippedUpdatesDir, { recursive: true, force: true }); } catch {}
});

function readDb() {
  return JSON.parse(fs.readFileSync(updateDbPath(tmpDir), "utf-8"));
}

/** For the cases that deliberately hit the missing-directory path: the warning
 *  is asserted in its own test, and swallowed everywhere else. */
const silentLogger = { info() {}, warn() {} };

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
      shippedUpdatesDir,
      logger: { info() {}, warn() {} },
    });

    expect(result).toEqual({ action: "seeded", lastVersion: "0.2.19" });
    expect(readDb().lastVersion).toBe("0.2.19");

    const status = await readUpdateStatus({
      mainWorkspace: tmpDir,
      currentVersion: "0.2.19",
      shippedUpdatesDir,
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
      shippedUpdatesDir,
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
describe("skipUpdateGate reminder", () => {
  it("keeps every byte of an AGENTS.md that is not UTF-8, and adds the reminder once", async () => {
    await seedUpdateDbIfMissing({ mainWorkspace: tmpDir, currentVersion: "0.2.18", logger: silentLogger });
    const agentsPath = path.join(tmpDir, "AGENTS.md");
    const original = Buffer.from("# Caf\u00e9\nna\u00efve\n", "latin1");
    fs.writeFileSync(agentsPath, original);

    const { reminder } = await skipUpdateGate({ mainWorkspace: tmpDir, currentVersion: "0.2.19" });
    const expected = Buffer.concat([Buffer.from(`${reminder}\n`), original]);
    expect(fs.readFileSync(agentsPath).equals(expected)).toBe(true);

    await skipUpdateGate({ mainWorkspace: tmpDir, currentVersion: "0.2.19" });
    expect(fs.readFileSync(agentsPath).equals(expected)).toBe(true);
  });
});

describe("listPendingUpdateVersions version window", () => {
  function shipNote(version: string): void {
    fs.mkdirSync(path.join(shippedUpdatesDir, "2099"), { recursive: true });
    fs.writeFileSync(path.join(shippedUpdatesDir, "2099", `${version}.md`), `notes for ${version}\n`);
  }

  it("includes a note strictly newer than lastVersion", async () => {
    shipNote("0.2.18");
    await expect(listPendingUpdateVersions("0.2.17", "0.2.19", shippedUpdatesDir)).resolves.toEqual(["0.2.18"]);
  });

  it("excludes a note equal to lastVersion (the lower bound is exclusive)", async () => {
    shipNote("0.2.18");
    await expect(listPendingUpdateVersions("0.2.18", "0.2.19", shippedUpdatesDir)).resolves.toEqual([]);
  });

  it("includes a note equal to currentVersion (the upper bound is inclusive)", async () => {
    shipNote("0.2.19");
    await expect(listPendingUpdateVersions("0.2.17", "0.2.19", shippedUpdatesDir)).resolves.toEqual(["0.2.19"]);
  });

  it("excludes a note newer than currentVersion (notes shipped ahead of the build)", async () => {
    shipNote("0.3.0");
    await expect(listPendingUpdateVersions("0.2.17", "0.2.19", shippedUpdatesDir)).resolves.toEqual([]);
  });

  it("orders by semver, not by the order the filenames are read", async () => {
    shipNote("0.2.9");
    shipNote("0.2.10");
    shipNote("0.2.2");
    await expect(listPendingUpdateVersions("0.2.1", "0.2.19", shippedUpdatesDir)).resolves.toEqual([
      "0.2.2",
      "0.2.9",
      "0.2.10",
    ]);
  });

  it("skips names that are not version-shaped and files that are not markdown", async () => {
    shipNote("0.2.18");
    fs.writeFileSync(path.join(shippedUpdatesDir, "2099", "README.md"), "not a version\n");
    fs.writeFileSync(path.join(shippedUpdatesDir, "2099", "0.2.17.txt"), "not markdown\n");
    await expect(listPendingUpdateVersions("0.2.1", "0.2.19", shippedUpdatesDir)).resolves.toEqual(["0.2.18"]);
  });

  it("treats an absent shipped directory as no pending updates, never an error", async () => {
    const absent = path.join(shippedUpdatesDir, "does-not-exist");
    // Asserted rather than assumed, so the case cannot pass without reaching
    // the ENOENT path it exists to pin.
    expect(fs.existsSync(absent)).toBe(false);
    await expect(
      listPendingUpdateVersions("0.0.1", "9.9.9", absent, silentLogger),
    ).resolves.toEqual([]);
  });

  it("treats an unset shipped directory the same way, rather than throwing", async () => {
    await expect(listPendingUpdateVersions("0.0.1", "9.9.9", "", silentLogger)).resolves.toEqual(
      [],
    );
  });

  it("says so in the log when the directory is missing, so a wiring fault is not silent", async () => {
    const warnings: string[] = [];
    const absent = path.join(shippedUpdatesDir, "does-not-exist");
    await listPendingUpdateVersions("0.0.1", "9.9.9", absent, {
      info() {},
      warn: (m) => warnings.push(m),
    });
    await listPendingUpdateVersions("0.0.1", "9.9.9", "", {
      info() {},
      warn: (m) => warnings.push(m),
    });
    // The behaviour above is indistinguishable from a release that genuinely
    // ships no notes, so the log line is the only thing separating "nothing to
    // do" from "the gate has been wired to a directory that does not exist".
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain(absent);
    for (const warning of warnings) expect(warning).toContain("[update-gate]");
  });
});

/**
 * The runtime owns finding the notes (`resolvePlayerOneShippedUpdatesDir`), and
 * since ruling R4 they ship as a runtime asset: one layout,
 * `<package root>/assets/version-updates` (the former ops/updates). Losing
 * the shape is silent -- the gate finds zero notes, auto-clears, and no
 * operator ever sees a release note again -- so the resolved dir must be the
 * repo's own committed notes tree in a source checkout, verifiably non-empty.
 */
describe("shipped updates dir deploy shape", () => {
  it("resolves the committed version-updates asset tree", () => {
    const packageRoot = resolvePlayerOnePackageRootSync({
      cwd: path.resolve(process.cwd(), "..", "runtime"),
    });
    const [dir] = playerOneShippedUpdatesDirCandidates(packageRoot);
    expect(path.basename(dir)).toBe("version-updates");
    expect(path.basename(path.dirname(dir))).toBe("assets");
    // The committed notes are really there: a shape that resolved an empty
    // or missing tree would auto-clear every release note silently.
    expect(fs.existsSync(dir)).toBe(true);
    expect(fs.readdirSync(dir).length).toBeGreaterThan(0);
  });
});
