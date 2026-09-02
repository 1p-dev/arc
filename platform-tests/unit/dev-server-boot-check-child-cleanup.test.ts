import { spawn } from "node:child_process";
import { connect, createServer } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/**
 * The ui-dev-boot lane runs `scripts/dev-server-boot-check.mjs` with
 * `--strictPort`, so a child it leaves behind poisons every later run on the
 * box: the next boot check fails with "Port already in use", a different fault
 * that points at whatever change happened to be under test. That is not
 * hypothetical -- a leaked vite held :5217 for over half an hour after a
 * readiness timeout, and the check's own message said `exit=null` while
 * reporting the timeout as if the child were gone.
 *
 * The fixture is the shape that actually bit: the direct child is a wrapper
 * that exits politely on SIGTERM, and the process that HOLDS THE PORT is its
 * grandchild, which ignores SIGTERM. Waiting on the direct child alone declares
 * success while the port stays bound, so this case fails against a fix that
 * only kills (or only awaits) the child it spawned.
 */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const checkScript = join(repoRoot, "scripts", "dev-server-boot-check.mjs");
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** A port bound by a process the check must reach through its direct child. */
function isPortBound(port: number): Promise<boolean> {
  return new Promise((resolveBound) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (bound: boolean) => {
      socket.destroy();
      resolveBound(bound);
    };
    socket.setTimeout(2_000);
    socket.on("connect", () => done(true));
    socket.on("timeout", () => done(false));
    socket.on("error", () => done(false));
  });
}

/** A port the OS says is free right now, so this suite never fights :5217. */
function reserveFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolvePort(port));
    });
  });
}

async function writeFakeServer(): Promise<{ dir: string; argv: string[]; port: number }> {
  const dir = mkdtempSync(join(tmpdir(), "dev-boot-check-"));
  tempDirs.push(dir);
  const port = await reserveFreePort();

  writeFileSync(
    join(dir, "holder.mjs"),
    [
      'import net from "node:net";',
      "// Ignores SIGTERM on purpose: the port is only freed by an escalation to",
      "// SIGKILL, which is what a leaked vite behaved like.",
      'process.on("SIGTERM", () => {});',
      'net.createServer().listen(Number(process.argv[2]), "127.0.0.1");',
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(dir, "wrapper.mjs"),
    [
      'import { spawn } from "node:child_process";',
      'import { join, dirname } from "node:path";',
      'import { fileURLToPath } from "node:url";',
      "const here = dirname(fileURLToPath(import.meta.url));",
      'spawn(process.execPath, [join(here, "holder.mjs"), process.argv[2]], {',
      '  stdio: "ignore",',
      "});",
      "// Never serves anything, so the check can only end at its readiness",
      "// deadline -- the path that leaked the child.",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
    "utf8",
  );

  return { dir, port, argv: [process.execPath, join(dir, "wrapper.mjs")] };
}

describe("dev-server-boot-check cleans up the server it started", () => {
  it("kills the whole tree on a readiness timeout and frees the strict port", async () => {
    const { argv, dir, port } = await writeFakeServer();

    const run = spawn(process.execPath, [checkScript], {
      // The fixture directory, not `ui/`: the check clears `node_modules/.vite`
      // under its cwd, and `ui/node_modules` is a symlink into the main
      // checkout in every lane worktree. A test must not delete another tree's
      // build cache to prove a signal was delivered.
      cwd: dir,
      env: {
        ...process.env,
        DEV_BOOT_PORT: String(port),
        DEV_BOOT_READY_MS: "3000",
        DEV_BOOT_SCAN_MS: "0",
        DEV_BOOT_SERVER_CMD: JSON.stringify([...argv, String(port)]),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [run.stdout, run.stderr]) {
      stream?.setEncoding("utf8");
      stream?.on("data", (chunk: string) => {
        output += chunk;
      });
    }
    const exitCode = await new Promise<number | null>((resolveExit) => {
      run.on("exit", (code) => resolveExit(code));
    });

    // The port first, because it is the fact that mattered: the old teardown
    // left this bound and every later run failed on it. Reverting the fix must
    // fail HERE, not on a message.
    expect(await isPortBound(port)).toBe(false);

    // The control that the fixture is real: a server that never answers must
    // still be reported as a failure, or a free port would be free for the
    // wrong reason.
    expect(exitCode).toBe(1);
    expect(output).toContain("dev server did not serve /");
    // And the verdict carries the child's fate, which is what the old message
    // dropped: it printed `exit=null` and acted on nothing.
    expect(output).toMatch(/child (exited with code|killed by|never exited)/u);
    expect(output).not.toContain("process group is STILL ALIVE");
  }, 60_000);

  it("the fixture really does hold the port while it is running", async () => {
    // The positive control for the assertion above: without it, "the port is
    // not bound" passes against a fake that never bound anything.
    const { argv, port } = await writeFakeServer();
    const wrapper = spawn(argv[0] as string, [...argv.slice(1), String(port)], {
      stdio: "ignore",
      detached: true,
    });
    try {
      let bound = false;
      for (let attempt = 0; attempt < 40 && !bound; attempt += 1) {
        await new Promise((r) => setTimeout(r, 100));
        bound = await isPortBound(port);
      }
      expect(bound).toBe(true);
    } finally {
      try {
        process.kill(-(wrapper.pid as number), "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }, 30_000);
});
