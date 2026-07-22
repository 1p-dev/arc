import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  checkUpdateGate,
  clearUpdateGate,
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
