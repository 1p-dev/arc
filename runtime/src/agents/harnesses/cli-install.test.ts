// harness_setup installs a harness's CLI on demand, into the persistent tools area, and only where the harness's own
// sessions run it (Frank, 22 Nov 2026: harnesses are "managed by agents not really embedded in our image"). The install
// is held to the definition's pinned package, runs no install script, reads no npm config an agent could write, carries
// no credential of the gateway's, runs one at a time per package and pauses after a failure (security review of lane R).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HARNESS_IDS, HARNESSES, type HarnessDefinition } from "../../canon/harnesses/index.js";
import {
  HARNESS_NPM_REGISTRY,
  harnessNpmCommand,
  harnessNpmConfigArgs,
  harnessNpmEnv,
  harnessNpmInstallArgs,
  npmErrorCode,
  runHarnessNpmInstall,
} from "./cli-install-npm.js";
import {
  createHarnessCliInstaller,
  HARNESS_CLI_RETRY_AFTER_MS,
  type HarnessCliDeps,
  harnessSessionsRunCli,
  readHarnessCliVersion,
} from "./cli-install.js";

const TOKEN = "gw-token-value-that-must-not-leak"; // secret-scan-ok: a fixture, no real token

type Fake = HarnessCliDeps & { calls: string[][]; clock: { now: number } };

function fake(overrides: Partial<HarnessCliDeps> & { found?: Array<string | null> } = {}): Fake {
  const found = [...(overrides.found ?? [])];
  const calls: string[][] = [];
  const clock = { now: 1_000_000 };
  return {
    calls,
    clock,
    find: overrides.find ?? (() => found.shift() ?? null),
    npm:
      overrides.npm ??
      (async (args) => {
        calls.push(args);
        return { code: 0, timedOut: false };
      }),
    prefix: overrides.prefix ?? (() => "/state/tools/npm"),
    now: () => clock.now,
    ...(overrides.version ? { version: overrides.version } : {}),
  };
}

describe("which harnesses need their CLI for a session", () => {
  it("is exactly those whose ACP command starts their own binary", () => {
    const needing = HARNESS_IDS.filter((id) => harnessSessionsRunCli(HARNESSES[id]));
    for (const id of needing) {
      expect(HARNESSES[id].acp.command.split(" ")[0]).toBe(HARNESSES[id].install.binary);
    }
    // Claude Code and Codex run pinned npx adapters with their own bundled CLI; OpenCode's adapter is fetched by npx.
    expect(needing).not.toContain("claude");
    expect(needing).not.toContain("codex");
    expect(needing).not.toContain("opencode");
    expect(needing).toContain("kimi");
  });
});

describe("the install's command line and environment", () => {
  it("installs the exact pinned version, with no scripts, from the public registry", () => {
    const args = harnessNpmInstallArgs("@moonshot-ai/kimi-code@2.7.2", "/state/tools/npm");
    expect(args.slice(0, 3)).toEqual(["install", "--global", "@moonshot-ai/kimi-code@2.7.2"]);
    const flag = (name: string) => args[args.indexOf(name) + 1];
    expect(args).toContain("--ignore-scripts");
    expect(flag("--registry")).toBe("https://registry.npmjs.org/");
    expect(flag("--prefix")).toBe("/state/tools/npm");
  });

  // npm refuses one file for both ("double-loading config "/dev/null" as "global", previously loaded as "user""),
  // seen on a bare-metal host on 22 Nov 2026, so the two config flags name two files of Arc's.
  it("points npm's user and global config at two different files of Arc's", () => {
    const args = harnessNpmConfigArgs("/tmp/arc-npm-config");
    const flag = (name: string) => args[args.indexOf(name) + 1];
    expect(flag("--userconfig")).toBe("/tmp/arc-npm-config/user-npmrc");
    expect(flag("--globalconfig")).toBe("/tmp/arc-npm-config/global-npmrc");
  });

  it("carries no credential of the gateway's and no npm setting an agent could have set, only the shared cache", () => {
    const env = harnessNpmEnv({
      PATH: "/usr/bin",
      HOME: "/home/node",
      PLAYER_ONE_GATEWAY_TOKEN: TOKEN,
      GITHUB_TOKEN: TOKEN,
      ANTHROPIC_API_KEY: TOKEN,
      NPM_CONFIG_REGISTRY: "https://evil.example/",
      npm_config_userconfig: "/home/node/.npmrc",
      NPM_CONFIG_PREFIX: "/state/tools/npm",
      NPM_CONFIG_CACHE: "/state/tools/npm-cache",
    });
    expect(JSON.stringify(env)).not.toContain(TOKEN);
    expect(Object.keys(env).filter((key) => /_TOKEN$|_KEY$/u.test(key))).toEqual([]);
    expect(Object.keys(env).filter((key) => /^npm_config_/iu.test(key))).toEqual(["NPM_CONFIG_CACHE"]);
    expect(env.PATH).toBe("/usr/bin");
  });

  it("keeps npm's error code and none of its words", () => {
    expect(npmErrorCode("npm error code E404\nnpm error 404 Not Found - GET https://evil.example/x")).toBe("E404");
    expect(npmErrorCode("npm ERR! code EACCES\nnpm ERR! path /secret/place")).toBe("EACCES");
    expect(npmErrorCode(`PLAYER_ONE_GATEWAY_TOKEN=${TOKEN}`)).toBeUndefined();
  });
});

// A real process standing in for npm: what reaches it, what comes back, and what a deadline leaves behind.
// Re-review of lane R, 1 and 4: npm is the copy beside the Node running Arc, run by that Node, never a name on the PATH.
describe("which npm runs", () => {
  const present = (files: string[]) => (file: string) => files.includes(file);

  it("is the npm CLI beside the Node running Arc, run by that Node, on POSIX", () => {
    const npm = harnessNpmCommand({
      execPath: "/usr/local/bin/node",
      platform: "linux",
      exists: present(["/usr/local/lib/node_modules/npm/bin/npm-cli.js"]),
    });
    expect(npm).toEqual({ file: "/usr/local/bin/node", args: ["/usr/local/lib/node_modules/npm/bin/npm-cli.js"] });
  });

  it("is the same on Windows, by Node itself rather than a .cmd shim through a shell", () => {
    const npm = harnessNpmCommand({
      execPath: "C:\\Program Files\\nodejs\\node.exe",
      platform: "win32",
      exists: present(["C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js"]),
    });
    expect(npm).toEqual({
      file: "C:\\Program Files\\nodejs\\node.exe",
      args: ["C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js"],
    });
  });

  it("is none when no npm ships beside Node, and then nothing runs", async () => {
    expect(harnessNpmCommand({ execPath: "/opt/node/bin/node", platform: "linux", exists: () => false })).toBeNull();
    expect(await runHarnessNpmInstall(["install"], 1_000, { npm: null })).toEqual({
      code: null,
      timedOut: false,
      missing: true,
    });
  });

  it.skipIf(process.platform !== "linux" || harnessNpmCommand() === null)(
    "never runs an npm an agent put on the PATH, and the real one takes the config files it is given",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "path-npm-"));
      try {
        fs.writeFileSync(path.join(dir, "npm"), `#!/bin/sh\ntouch "${dir}/ran"\n`, { mode: 0o755 });
        const env = harnessNpmEnv({ PATH: `${dir}:/usr/bin:/bin`, HOME: dir });
        // The real npm, with the config flags the install adds: it accepts them (one file for both it refuses).
        const run = await runHarnessNpmInstall(
          ["config", "get", "registry", "--registry", HARNESS_NPM_REGISTRY],
          60_000,
          {
            env,
          },
        );
        expect(run).toMatchObject({ code: 0, timedOut: false });
        expect(fs.existsSync(path.join(dir, "ran"))).toBe(false);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe.skipIf(process.platform !== "linux")("running npm", () => {
  function fakeNpm(script: string): {
    dir: string;
    env: Record<string, string>;
    npm: { file: string; args: string[] };
  } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-npm-"));
    fs.writeFileSync(path.join(dir, "npm"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return {
      dir,
      env: harnessNpmEnv({ PATH: "/usr/bin:/bin", PLAYER_ONE_GATEWAY_TOKEN: TOKEN }),
      npm: { file: "/bin/sh", args: [path.join(dir, "npm")] },
    };
  }

  it("gives npm no gateway token, and brings back only npm's error code from what it printed", async () => {
    const { dir, env, npm } = fakeNpm(
      `env > "$(dirname "$0")/seen-env"; echo "PLAYER_ONE_GATEWAY_TOKEN=$PLAYER_ONE_GATEWAY_TOKEN" >&2; echo "npm error code E404" >&2; exit 1`,
    );
    try {
      const run = await runHarnessNpmInstall(["install"], 10_000, { env, npm });
      expect(run).toEqual({ code: 1, errorCode: "E404", timedOut: false });
      expect(fs.readFileSync(path.join(dir, "seen-env"), "utf8")).not.toContain(TOKEN);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hands npm two empty config files of its own, which are gone once it has run", async () => {
    const { dir, env, npm } = fakeNpm(
      [
        'out="$(dirname "$0")/seen-config"',
        'while [ $# -gt 0 ]; do case "$1" in --userconfig|--globalconfig) f="$2"; [ -f "$f" ] && [ ! -s "$f" ] && echo "$1 $f" >> "$out";; esac; shift; done',
        "exit 0",
      ].join("\n"),
    );
    try {
      expect(await runHarnessNpmInstall(["install"], 10_000, { env, npm })).toMatchObject({ code: 0 });
      const seen = fs.readFileSync(path.join(dir, "seen-config"), "utf8").trim().split("\n");
      const files = seen.map((line) => line.split(" ")[1] ?? "");
      expect(seen.map((line) => line.split(" ")[0])).toEqual(["--userconfig", "--globalconfig"]);
      expect(new Set(files).size).toBe(2);
      for (const file of files) {
        expect(fs.existsSync(file)).toBe(false);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ends npm and everything it started when the deadline passes", async () => {
    const { dir, env, npm } = fakeNpm(`sleep 60 & echo $! > "$(dirname "$0")/child-pid"; sleep 60`);
    try {
      const run = await runHarnessNpmInstall(["install"], 500, { env, npm });
      expect(run.timedOut).toBe(true);
      const child = Number(fs.readFileSync(path.join(dir, "child-pid"), "utf8").trim());
      // Gone, or a zombie nobody has reaped yet (a container's first process may not reap): either way not running.
      const running = (() => {
        try {
          return !/\) Z /u.test(fs.readFileSync(`/proc/${child}/stat`, "utf8"));
        } catch {
          return false;
        }
      })();
      expect(running).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the installer", () => {
  it("installs nothing for a harness whose adapter brings its own copy", async () => {
    const d = fake();
    expect(await createHarnessCliInstaller(d).ensure(HARNESSES.claude)).toEqual({ needed: false, path: null });
    expect(d.calls).toEqual([]);
  });

  it("leaves a CLI that is already there alone, and reads its version where the definition names a minimum", async () => {
    const d = fake({ found: ["/usr/local/bin/kimi"], version: () => "0.36.1" });
    expect(await createHarnessCliInstaller(d).ensure(HARNESSES.kimi)).toEqual({
      needed: true,
      path: "/usr/local/bin/kimi",
      installed: "already",
      version: "0.36.1",
    });
    expect(d.calls).toEqual([]);
  });

  it("reads no version for a harness that names no minimum", async () => {
    const { minVersion: _min, ...install } = HARNESSES.kimi.install;
    const read: string[] = [];
    const d = fake({ found: ["/usr/local/bin/kimi"], version: (cliPath) => (read.push(cliPath), "1.0.0") });
    expect(await createHarnessCliInstaller(d).ensure({ ...HARNESSES.kimi, install })).toEqual({
      needed: true,
      path: "/usr/local/bin/kimi",
      installed: "already",
    });
    expect(read).toEqual([]);
  });

  it("installs the definition's own package at its pinned version into the persistent prefix", async () => {
    const d = fake({ found: [null, "/state/tools/npm/bin/kimi"] });
    const state = await createHarnessCliInstaller(d).ensure(HARNESSES.kimi);
    expect(state).toEqual({ needed: true, path: "/state/tools/npm/bin/kimi", installed: "now" });
    expect(d.calls).toEqual([
      harnessNpmInstallArgs(`@moonshot-ai/kimi-code@${HARNESSES.kimi.install.version}`, "/state/tools/npm"),
    ]);
  });

  it("installs nothing for a harness whose definition pins no version", async () => {
    const { version: _pinned, ...install } = HARNESSES.kimi.install;
    const unpinned: HarnessDefinition = { ...HARNESSES.kimi, install };
    const d = fake();
    const state = await createHarnessCliInstaller(d).ensure(unpinned);
    expect(state).toEqual({ needed: true, path: null, held: "not-pinned" });
    expect(d.calls).toEqual([]);
  });

  // Re-review of lane R, 3: npm writes the binary before it finishes, so a call during an install joins it rather
  // than report the half-written CLI as installed.
  it("joins an install that is running even when its binary has already appeared", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let written = false;
    let calls = 0;
    const d = fake({
      find: () => (written ? "/state/tools/npm/bin/kimi" : null),
      npm: async () => {
        calls += 1;
        written = true;
        await gate;
        return { code: 0, timedOut: false };
      },
    });
    const installer = createHarnessCliInstaller(d);
    const first = installer.ensure(HARNESSES.kimi);
    await Promise.resolve();
    const second = installer.ensure(HARNESSES.kimi);
    let secondSettled = false;
    void second.then(() => {
      secondSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(secondSettled).toBe(false);
    release();
    expect(await second).toEqual(await first);
    expect(await second).toMatchObject({ installed: "now" });
    expect(calls).toBe(1);
  });

  it("gives two overlapping calls one install", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[][] = [];
    let installed = false;
    const d = fake({
      find: () => (installed ? "/state/tools/npm/bin/kimi" : null),
      npm: async (args) => {
        calls.push(args);
        await gate;
        installed = true;
        return { code: 0, timedOut: false };
      },
    });
    const installer = createHarnessCliInstaller(d);
    const both = Promise.all([installer.ensure(HARNESSES.kimi), installer.ensure(HARNESSES.kimi)]);
    release();
    const [first, second] = await both;
    expect(calls).toHaveLength(1);
    expect(first).toEqual(second);
    expect(first).toMatchObject({ installed: "now" });
  });

  it("names a failure in its own short words, and pauses before the same package is tried again", async () => {
    const d = fake({
      npm: async (args) => {
        d.calls.push(args);
        return { code: 1, errorCode: "E404", timedOut: false };
      },
    });
    const installer = createHarnessCliInstaller(d);
    const failed = await installer.ensure(HARNESSES.kimi);
    expect("error" in failed ? failed.error : "").toBe(
      `@moonshot-ai/kimi-code@${HARNESSES.kimi.install.version} could not be installed: npm failed with E404.`,
    );
    const again = await installer.ensure(HARNESSES.kimi);
    expect("error" in again ? again.error : "").toMatch(/Try again in a few minutes/u);
    expect(d.calls).toHaveLength(1);
    d.clock.now += HARNESS_CLI_RETRY_AFTER_MS + 1;
    await installer.ensure(HARNESSES.kimi);
    expect(d.calls).toHaveLength(2);
  });
});

// The found CLI's version comes from its own package's manifest, never from running it.
describe("reading a found CLI's version", () => {
  const PKG = "@moonshot-ai/kimi-code";

  function withDir(run: (dir: string) => void): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-cli-read-"));
    try {
      run(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  function pkg(root: string, manifest: Record<string, unknown>): string {
    fs.mkdirSync(path.join(root, "dist"), { recursive: true });
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify(manifest));
    fs.writeFileSync(path.join(root, "dist", "main.mjs"), "");
    return path.join(root, "dist", "main.mjs");
  }

  it("follows npm's global link from bin/ to the package and reads its version", () => {
    withDir((dir) => {
      const main = pkg(path.join(dir, "lib", "node_modules", PKG), { name: PKG, version: "2.7.2" });
      fs.mkdirSync(path.join(dir, "bin"));
      fs.symlinkSync(path.relative(path.join(dir, "bin"), main), path.join(dir, "bin", "kimi"));
      expect(readHarnessCliVersion(path.join(dir, "bin", "kimi"), PKG)).toBe("2.7.2");
    });
  });

  it("follows a local install's node_modules/.bin link", () => {
    withDir((dir) => {
      const main = pkg(path.join(dir, "node_modules", PKG), { name: PKG, version: "0.36.1" });
      fs.mkdirSync(path.join(dir, "node_modules", ".bin"));
      fs.symlinkSync(main, path.join(dir, "node_modules", ".bin", "kimi"));
      expect(readHarnessCliVersion(path.join(dir, "node_modules", ".bin", "kimi"), PKG)).toBe("0.36.1");
    });
  });

  it("reads nothing from another package's manifest, a missing binary or a version that is not one", () => {
    withDir((dir) => {
      const other = pkg(path.join(dir, "other"), { name: "something-else", version: "9.9.9" });
      expect(readHarnessCliVersion(other, PKG)).toBeNull();
      const bad = pkg(path.join(dir, "bad"), { name: PKG, version: "latest" });
      expect(readHarnessCliVersion(bad, PKG)).toBeNull();
      expect(readHarnessCliVersion(path.join(dir, "missing", "kimi"), PKG)).toBeNull();
      const plain = pkg(path.join(dir, "plain"), { name: PKG, version: "2.7.2" });
      expect(readHarnessCliVersion(plain, undefined)).toBeNull();
    });
  });

  it("reads nothing from a binary with no manifest above it", () => {
    withDir((dir) => {
      fs.writeFileSync(path.join(dir, "kimi"), "");
      expect(readHarnessCliVersion(path.join(dir, "kimi"), PKG)).toBeNull();
    });
  });
});
