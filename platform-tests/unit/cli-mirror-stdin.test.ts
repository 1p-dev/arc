import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { CLI_MIRROR_STDIO } from "../../runtime/src/agents/tools/cli-mirror.js";

/**
 * Regression cover for the 2026-08-16 "coding CLI is stuck" report on
 * tenant-1a2b3c4e.
 *
 * cli_mirror spawned with Node's default stdio, so the child got an stdin pipe
 * that cli_mirror never wrote to and never closed. A CLI that drains stdin
 * before starting work blocks there until the turn's timeout kills it. The CLI
 * in that report did precisely that -- it read stdin to EOF before even
 * checking credentials -- so a hello world produced nothing for ten minutes
 * and the agent gave up and did the work itself.
 *
 * Measured on mai against the real binary: stdin=/dev/null exits in 12ms,
 * stdin=open-pipe takes 25,021ms (exactly the pipe's lifetime), then emits
 * byte-identical output. The wait was pure stdin blocking.
 */

/** Run a child the way cli_mirror does, returning how long it took to exit. */
function runWithMirrorStdio(
  argv: readonly string[],
  stdio: readonly string[],
): Promise<{ elapsedMs: number; code: number | null }> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(argv[0]!, argv.slice(1), { stdio: [...stdio] as never });
    child.stdout?.resume();
    child.stderr?.resume();
    child.on("close", (code) => resolve({ elapsedMs: Date.now() - startedAt, code }));
  });
}

// A child that drains stdin to EOF, then does its work.
const DRAINS_STDIN = [
  process.execPath,
  "-e",
  "const c=[];process.stdin.on('data',d=>c.push(d)).on('end',()=>{process.stdout.write('started');process.exit(0)});",
];

describe("cli_mirror child stdin", () => {
  it("gives the child /dev/null rather than a pipe nobody closes", () => {
    // The whole fix in one line: an ignored stdin is EOF the instant the child
    // reads it. A "pipe" here reopens the ten-minute hang.
    expect(CLI_MIRROR_STDIO[0]).toBe("ignore");
    expect([...CLI_MIRROR_STDIO]).toEqual(["ignore", "pipe", "pipe"]);
  });

  it("lets a stdin-draining child finish immediately", async () => {
    const { elapsedMs, code } = await runWithMirrorStdio(DRAINS_STDIN, CLI_MIRROR_STDIO);
    expect(code).toBe(0);
    // Generous bound: the point is that it terminates on its own at all, with
    // nothing ever writing to or closing its stdin.
    expect(elapsedMs).toBeLessThan(10_000);
  }, 20_000);

  it("hangs with the default pipe stdio, which is the bug being prevented", async () => {
    // Proves the guard above is load-bearing rather than decorative: the same
    // child under the old stdio never exits on its own, so we must kill it.
    const child = spawn(DRAINS_STDIN[0]!, DRAINS_STDIN.slice(1), {
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdout?.resume();
    child.stderr?.resume();

    const exitedOnItsOwn = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 2_000);
      child.on("close", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });

    expect(exitedOnItsOwn).toBe(false);
    child.kill("SIGKILL");
  }, 20_000);
});
