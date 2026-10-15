import { spawn } from "node:child_process";
import { connect, createServer } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

/**
 * The scheme the check probes must be the one the server is actually serving
 * (old tracker #691).
 *
 * `ui/vite.config.ts` serves HTTPS only when `dev-certs/_wildcard.localhost+1{,-key}.pem`
 * exist, and `dev-certs/` is gitignored. So the dev server speaks HTTPS on a
 * machine that once ran `mkcert` and HTTP everywhere else -- and the check,
 * which hard-coded `https:`, read a perfectly healthy HTTP server as dead:
 * "VITE ready in 206 ms" followed by "did not serve / within 90s". It failed
 * that way on both Release batteries of 2026-09-03 and in every lane worktree,
 * and passed in exactly one place, the one checkout holding two untracked pem
 * files. Measured at the same sha: `GET http://127.0.0.1:5219/` answered 200
 * with 7,665 bytes while `GET https://.../` failed the TLS handshake.
 *
 * The fixture is a PLAIN HTTP server that announces itself the way vite does.
 * Against the hard-coded version it times out; against a check that reads the
 * announcement it passes.
 */
async function writePlainHttpServer(): Promise<{ dir: string; argv: string[]; port: number }> {
  const dir = mkdtempSync(join(tmpdir(), "dev-boot-http-"));
  tempDirs.push(dir);
  const port = await reserveFreePort();

  // The check walks `<cwd>/src` for modules to request, so the fixture needs
  // one. A single file also proves the module sweep ran over http.
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "main.ts"), "export const ok = true;\n", "utf8");

  writeFileSync(
    join(dir, "http-server.mjs"),
    [
      'import http from "node:http";',
      "const port = Number(process.argv[2]);",
      "http",
      '  .createServer((_req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<!doctype html>"); })',
      '  .listen(port, "127.0.0.1", () => {',
      "    // vite's own banner, colour and arrow included, because the scheme is",
      "    // read out of exactly this line.",
      '    console.log("\\n  \\u001b[32mVITE v5.4.19\\u001b[39m  \\u001b[2mready in\\u001b[22m 206 ms\\n");',
      '    console.log("  \\u001b[32m\\u27a4\\u001b[39m  \\u001b[1mLocal\\u001b[22m:   \\u001b[36mhttp://localhost:" + port + "/\\u001b[39m");',
      "  });",
      "",
    ].join("\n"),
    "utf8",
  );

  return { dir, port, argv: [process.execPath, join(dir, "http-server.mjs")] };
}

describe("dev-server-boot-check probes the scheme the server is serving", () => {
  it("passes against a plain HTTP dev server, the shape every fresh checkout has", async () => {
    const { argv, dir, port } = await writePlainHttpServer();

    const run = spawn(process.execPath, [checkScript], {
      cwd: dir,
      env: {
        ...process.env,
        DEV_BOOT_PORT: String(port),
        DEV_BOOT_READY_MS: "20000",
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

    expect(output).not.toContain("did not serve /");
    expect(exitCode).toBe(0);
    // The verdict names the scheme it settled on, so the next reader of a
    // failure is not left guessing which one was tried.
    expect(output).toContain(`dev server booted on http://127.0.0.1:${port}`);
    expect(output).toContain("/ -> 200");
    expect(output).toContain("1 ui modules requested, 0 failing");
    expect(await isPortBound(port)).toBe(false);
  }, 60_000);

  it("still says which scheme it tried when nothing answers on either", async () => {
    // The control: reading the announcement must not turn "no server" into a
    // pass. This fixture prints no banner and never listens.
    const dir = mkdtempSync(join(tmpdir(), "dev-boot-silent-"));
    tempDirs.push(dir);
    const port = await reserveFreePort();
    writeFileSync(join(dir, "silent.mjs"), "setInterval(() => {}, 1000);\n", "utf8");

    const run = spawn(process.execPath, [checkScript], {
      cwd: dir,
      env: {
        ...process.env,
        DEV_BOOT_PORT: String(port),
        DEV_BOOT_READY_MS: "3000",
        DEV_BOOT_SCAN_MS: "0",
        DEV_BOOT_SERVER_CMD: JSON.stringify([process.execPath, join(dir, "silent.mjs")]),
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

    expect(exitCode).toBe(1);
    expect(output).toContain("over neither https nor http");
  }, 60_000);
});
