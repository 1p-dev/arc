import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { endProcessTree } from "./kill-tree.js";

/**
 * `endProcessTree` ends a process with everything under it and resolves once
 * they are gone. Real processes: a command in a session of its own, as a
 * coding CLI runs its shell commands, which a signal to the parent's group
 * never reaches, and one that ignores SIGTERM.
 */

const started: number[] = [];

afterEach(() => {
  // A failed test must not leave its processes running; a pid since reused by another process is left alone.
  for (const pid of started.splice(0)) {
    if (isRunning(pid) && isOurs(pid)) {
      process.kill(pid, "SIGKILL");
    }
  }
});

/** One of this file's processes, by its command line. */
function isOurs(pid: number): boolean {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("SIGTERM");
  } catch {
    return process.platform !== "linux";
  }
}

/** Running, a zombie not counted: it has ended and only waits to be reaped. */
function isRunning(pid: number): boolean {
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
      return state !== "Z" && state !== "X";
    } catch {
      return false;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A parent that starts a command in a session of its own, which ignores SIGTERM; resolves with both pids. */
async function startTree(): Promise<{ parentPid: number; commandPid: number }> {
  const command = "process.on('SIGTERM', () => {}); process.stdout.write('up'); setInterval(() => {}, 60000);";
  const parent = spawn(
    process.execPath,
    [
      "-e",
      `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(command)}], { detached: true, stdio: ["ignore", "pipe", "ignore"] });` +
        "c.stdout.once('data', () => process.stdout.write(String(c.pid))); setInterval(() => {}, 60000);",
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  const [chunk] = (await once(parent.stdout, "data")) as [Buffer];
  const commandPid = Number(String(chunk));
  started.push(parent.pid as number, commandPid);
  return { parentPid: parent.pid as number, commandPid };
}

describe.skipIf(process.platform === "win32")("endProcessTree", () => {
  it("ends a command in a session of its own that ignores SIGTERM, and resolves once it is gone", async () => {
    const { parentPid, commandPid } = await startTree();
    expect(isRunning(commandPid)).toBe(true);

    const ended = await endProcessTree(parentPid, { graceMs: 300 });

    expect(ended).toEqual(expect.arrayContaining([parentPid, commandPid]));
    expect(isRunning(parentPid)).toBe(false);
    expect(isRunning(commandPid)).toBe(false);
  });

  it("finds nothing to end for a pid no process has", async () => {
    // Above any pid_max, so no process on the host can be hit.
    expect(await endProcessTree(2 ** 30)).toEqual([]);
  });

  it("never ends the process that calls it", async () => {
    expect(await endProcessTree(process.pid)).toEqual([]);
  });
});
