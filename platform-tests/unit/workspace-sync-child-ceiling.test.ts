import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { classifySyncError } from "../../runtime/src/workspaces/mounts.js";
import type { RcloneJsonStats } from "../../runtime/src/workspaces/rclone-child.js";
import {
  describeCeilingKill,
  killRcloneChildren,
  rcloneChildIsRunning,
  rcloneChildProgress,
  runRcloneChild,
  shouldFallBackToWalk,
} from "../../runtime/src/workspaces/rclone-child.js";

/**
 * The watchdog, against a real child.
 *
 * This is the hold that has to work when the other two do not: GOMEMLIMIT is
 * advisory and a Go program can still outrun it, and the kernel's own OOM kill
 * takes the whole container. The gateway samples the child's RSS from /proc and
 * SIGKILLs it above the ceiling, and that behaviour cannot be proved with a
 * stub -- a fake spawn would exercise our arithmetic and none of the mechanics.
 * So these tests run a real process that really grows, and assert on what the
 * gateway did about it.
 *
 * The fake rclone stands in for the real one because the shape being tested is
 * the runner's, not rclone's: a process that writes JSON log lines to stderr,
 * exits with a code, and may grow while doing it.
 */

const MIB = 1024 * 1024;

// /proc/<pid>/status is where the RSS comes from, so this proves nothing
// anywhere else. The fleet is Linux and so is CI.
const onLinux = process.platform === "linux";

let binDir: string;

function writeFakeRclone(name: string, body: string): string {
  const file = path.join(binDir, name);
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return file;
}

beforeAll(() => {
  binDir = fs.mkdtempSync(path.join(os.tmpdir(), "rclone-child-ceiling-"));
});

afterAll(() => {
  killRcloneChildren();
  fs.rmSync(binDir, { recursive: true, force: true });
});

describe.skipIf(!onLinux)("rclone child memory ceiling", () => {
  it("kills a child that grows past its ceiling, and says what it cost", async () => {
    // Allocates and TOUCHES memory (an untouched buffer never reaches RSS),
    // then idles -- so only the watchdog can end this process.
    const binary = writeFakeRclone(
      "rclone-hog",
      `
      const held = [];
      setInterval(() => {
        const block = Buffer.alloc(24 * 1024 * 1024, 1);
        held.push(block);
      }, 20);
      setInterval(() => {}, 1000);
      `,
    );

    const ceilingBytes = 220 * MIB;
    const outcome = await runRcloneChild({
      operationId: "op-hog",
      args: ["bisync", "/local", "drive:Folder"],
      ceilingBytes,
      goMemLimitBytes: Math.floor(ceilingBytes * 0.8),
      binary,
      sampleIntervalMs: 50,
    });

    expect(outcome.killedForMemory).toBe(true);
    expect(outcome.ok).toBe(false);
    expect(outcome.signal).toBe("SIGKILL");
    expect(outcome.peakRssBytes).toBeGreaterThan(ceilingBytes);
    // Nothing was transferred, so this died in the listing phase and the mount
    // must fall back to the folder-by-folder walk.
    expect(outcome.phase).toBe("listing");
    expect(shouldFallBackToWalk(outcome)).toBe(true);

    // The operator-facing sentence carries the numbers and the classification
    // says this was ours, not the user's.
    expect(outcome.error).toContain("rclone_memory_ceiling_exceeded");
    expect(classifySyncError(outcome.error)?.kind).toBe("memory_ceiling");
    expect(describeCeilingKill({ peakRssBytes: 600 * MIB, ceilingBytes: 512 * MIB, phase: "listing" })).toContain(
      "600 MB",
    );

    // The child is reaped, not left behind.
    expect(rcloneChildIsRunning("op-hog")).toBe(false);
  }, 30_000);

  it("raises its own OOM score before exec, so the kernel takes rclone and not the gateway", async () => {
    const binary = writeFakeRclone(
      "rclone-score",
      `
      const fs = require("node:fs");
      process.stdout.write(fs.readFileSync("/proc/self/oom_score_adj", "utf8").trim());
      `,
    );

    const outcome = await runRcloneChild({
      operationId: "op-score",
      args: ["version"],
      ceilingBytes: 512 * MIB,
      goMemLimitBytes: 400 * MIB,
      binary,
      sampleIntervalMs: 50,
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.stdout.trim()).toBe("1000");
  }, 30_000);

  it("passes the ceiling to Go as a soft limit the child can read", async () => {
    const binary = writeFakeRclone("rclone-env", `process.stdout.write(process.env.GOMEMLIMIT ?? "unset");`);

    const outcome = await runRcloneChild({
      operationId: "op-env",
      args: ["version"],
      ceilingBytes: 256 * MIB,
      goMemLimitBytes: Math.floor(256 * MIB * 0.8),
      binary,
      sampleIntervalMs: 50,
    });

    expect(outcome.stdout.trim()).toBe("204MiB");
  }, 30_000);

  it("reads progress, bytes and the phase off the JSON log of a healthy pass", async () => {
    const binary = writeFakeRclone(
      "rclone-ok",
      `
      const log = (o) => process.stderr.write(JSON.stringify(o) + "\\n");
      log({ level: "info", msg: "Checking folders" });
      log({ level: "info", msg: "stats", stats: { bytes: 0, transfers: 0, checks: 12 } });
      log({ level: "info", msg: "stats", stats: { bytes: 4096, totalBytes: 4096, transfers: 3, checks: 12 } });
      setTimeout(() => process.exit(0), 50);
      `,
    );

    const seen: RcloneJsonStats[] = [];
    const outcome = await runRcloneChild({
      operationId: "op-ok",
      args: ["bisync", "/local", "drive:Folder"],
      ceilingBytes: 512 * MIB,
      goMemLimitBytes: 400 * MIB,
      binary,
      sampleIntervalMs: 50,
      onStats: (stats) => seen.push(stats),
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.bytesTransferred).toBe(4096);
    expect(outcome.phase).toBe("transferring");
    expect(seen.length).toBe(2);
    expect(outcome.killedForMemory).toBe(false);
    // Registry entries are removed on exit; a finished pass is not "running".
    expect(rcloneChildProgress("op-ok")).toBeUndefined();
  }, 30_000);

  /**
   * A zero from rclone's counters means "not measured", never "nothing moved":
   * a bisync verified as having copied two files still reported 0 there, and
   * recording that zero told an agent the transfer had failed. The child path
   * keeps the rc path's rule.
   */
  it("keeps a zero byte count as unknown rather than as zero", async () => {
    const binary = writeFakeRclone(
      "rclone-zero",
      `
      process.stderr.write(JSON.stringify({ level: "info", msg: "stats", stats: { bytes: 0, transfers: 0 } }) + "\\n");
      setTimeout(() => process.exit(0), 50);
      `,
    );

    const outcome = await runRcloneChild({
      operationId: "op-zero",
      args: ["sync", "/local", "drive:Folder"],
      ceilingBytes: 512 * MIB,
      goMemLimitBytes: 400 * MIB,
      binary,
      sampleIntervalMs: 50,
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.bytesTransferred).toBeUndefined();
  }, 30_000);

  it("carries rclone's own error text off a failed pass", async () => {
    const binary = writeFakeRclone(
      "rclone-fail",
      `
      const log = (o) => process.stderr.write(JSON.stringify(o) + "\\n");
      log({ level: "error", msg: "Failed to bisync: prior lock file found", object: "drive:Folder" });
      setTimeout(() => process.exit(7), 50);
      `,
    );

    const outcome = await runRcloneChild({
      operationId: "op-fail",
      args: ["bisync", "/local", "drive:Folder"],
      ceilingBytes: 512 * MIB,
      goMemLimitBytes: 400 * MIB,
      binary,
      sampleIntervalMs: 50,
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.exitCode).toBe(7);
    expect(outcome.error).toContain("prior lock file found");
    // The same classification the daemon path produced for the same text: a
    // benign collision, not a failure.
    expect(classifySyncError(outcome.error)?.kind).toBe("collision");
    // Not a memory death, so the mount keeps its fast listing.
    expect(shouldFallBackToWalk(outcome)).toBe(false);
  }, 30_000);

  it("treats Go's own out-of-memory death as a listing failure too", async () => {
    const binary = writeFakeRclone(
      "rclone-oom",
      `
      process.stderr.write("fatal error: runtime: out of memory\\n");
      setTimeout(() => process.exit(2), 50);
      `,
    );

    const outcome = await runRcloneChild({
      operationId: "op-oom",
      args: ["bisync", "/local", "drive:Folder"],
      ceilingBytes: 512 * MIB,
      goMemLimitBytes: 400 * MIB,
      binary,
      sampleIntervalMs: 50,
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.outOfMemory).toBe(true);
    expect(outcome.killedForMemory).toBe(false);
    expect(shouldFallBackToWalk(outcome)).toBe(true);
  }, 30_000);

  it("reports live counters while the child is running, and forgets them after", async () => {
    const binary = writeFakeRclone(
      "rclone-live",
      `
      const log = (o) => process.stderr.write(JSON.stringify(o) + "\\n");
      log({ level: "info", msg: "stats", stats: { bytes: 2048, transfers: 1 } });
      setTimeout(() => process.exit(0), 400);
      `,
    );

    const run = runRcloneChild({
      operationId: "op-live",
      args: ["sync", "/local", "drive:Folder"],
      ceilingBytes: 512 * MIB,
      goMemLimitBytes: 400 * MIB,
      binary,
      sampleIntervalMs: 50,
    });

    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(rcloneChildIsRunning("op-live")).toBe(true);
    expect(rcloneChildProgress("op-live")?.stats?.bytes).toBe(2048);

    await run;
    expect(rcloneChildIsRunning("op-live")).toBe(false);
  }, 30_000);
});
