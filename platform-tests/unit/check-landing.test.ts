/**
 * scripts/check-landing.sh is the one command a session runs before landing
 * runtime or platform-test code, so what it selects is pinned here through its
 * dry run. The v4.0.18 tag battery (run 41521990877) failed on whole-tree checks
 * that `vitest related` cannot see: the first case names them.
 */
import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

// Asynchronous: each check-landing dry run invokes bash + python for 6-16 s on
// runners, and calling execFileSync several times in one test starves Vitest
// 3's 60 s worker RPC timer (T-1204). Mirrors unit/ci-lane-scope.test.ts.
const execFileAsync = promisify(execFile);

// vitest runs this suite with platform-tests/ as the working directory.
const ROOT = resolve(process.cwd(), "..");

const SCRIPT = resolve(ROOT, "scripts/check-landing.sh");

// The plugin SDK's declaration build runs TypeScript 5.9 and emits declarations, so
// it fails on code tsgo (TypeScript 7) passes: on 2026-11-17 four `for await` loops
// over a fetch body stopped the runtime build on main with tsgo green.
const DTS = "plugin-sdk-dts: pnpm --dir runtime build:plugin-sdk:dts";

const plan = async (...paths: string[]): Promise<string> =>
  (
    await execFileAsync("bash", [SCRIPT, "--list", ...paths], {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    })
  ).stdout;

describe("check-landing", () => {
  it("runs the boundaries, lint and the tests that walk the tree for a runtime source file", async () => {
    const out = await plan("runtime/src/browser/locate/read.runtime.ts");
    expect(out).toContain("boundaries: pnpm --dir runtime check:boundaries");
    expect(out).toContain(DTS);
    expect(out).toContain("lint (1):");
    // On a widely imported module it selects most of the runtime.
    expect(out).not.toContain("related");
    for (const test of [
      "src/channels/message-log-privacy.guard.test.ts",
      "src/backup/census.test.ts",
      "src/agents/tools/tool-refusal.platform-codes.test.ts",
      "src/canon/agent-local-resource-principal.one-owner.test.ts",
      "unit/agent-tool-reachability-inventory.test.ts",
      "unit/tool-registry-advertised-list.test.ts",
    ]) {
      expect(out, test).toContain(test);
    }
    // They walk the repository, so the rules select them for every change, and
    // they test nothing but the CI scripts.
    expect(out).not.toContain("unit/ci-");
  });

  it("runs the declaration build for the runtime's TypeScript config, and not for a test file alone", async () => {
    // A test is not in the declaration build's program; the config decides how it compiles.
    expect(await plan("runtime/tsconfig.json")).toContain(DTS);
    expect(await plan("runtime/src/browser/locate/decide.test.ts")).not.toContain(DTS);
  }, 120_000);

  it("runs the boundaries chain, with the RPC reference's check, for every file the generator reads", async () => {
    // Nothing ran the RPC reference's check, and by 2026-11-18 the page was 29
    // methods behind the code. It is in the runtime's `check` chain now
    // (check:rpc-methods-doc), which the boundaries step runs: also for a test
    // or a JSON file the generator reads, not only a handler's source.
    for (const path of [
      "runtime/src/voice/telephony/admin-methods.ts",
      "runtime/src/gateway/server-methods-list.test.ts",
      "runtime/src/gateway/player-one-registrations/registration-order.json",
    ]) {
      expect(await plan(path), path).toContain("boundaries: pnpm --dir runtime check:boundaries");
    }
  }, 120_000);

  it("leaves out of lint what oxlint itself ignores, and keeps the rest", async () => {
    // An app's own scripts (runtime/assets/) are in oxlint's ignorePatterns: a lint list of only those made oxlint
    // say "No files found to lint" and fail the landing (A-1123-01, 25 Nov 2026).
    const lintOf = (out: string): string => out.slice(out.indexOf("lint ("), out.indexOf("runtime whole-tree tests"));
    expect(lintOf(await plan("runtime/assets/apps/arc-live/app.js", "runtime/assets/apps/arc-live/model.js"))).toBe(
      "lint (0):\n",
    );
    expect(lintOf(await plan("runtime/assets/apps/arc-live/app.js", "runtime/src/browser/locate/read.runtime.ts"))).toBe(
      "lint (1):\n  src/browser/locate/read.runtime.ts\n",
    );
    // A pattern is taken from runtime/ only: skills/ is runtime/skills/, and src/agents/skills/ is still linted.
    expect(lintOf(await plan("runtime/src/agents/skills/bundled-dir.ts"))).toBe(
      "lint (1):\n  src/agents/skills/bundled-dir.ts\n",
    );
  }, 120_000);

  // A-1125-33 (25 Nov 2026): two reds reached main and were first seen by the battery's gateway lanes: a first-start
  // config write (#228, gateway/server.impl.ts) broke the wizard test, and a tool factory count was left stale
  // (gateway/player-one-registrations). Both tests import what they check, so the rules never selected them.
  it("runs the boot canaries for a change to gateway boot, the tool registry or config loading", async () => {
    for (const path of [
      "runtime/src/gateway/server.impl.ts",
      "runtime/src/gateway/turn-limit-seed.ts",
      "runtime/src/gateway/player-one-registrations/registration-order.json",
      "runtime/src/config/io.ts",
    ]) {
      const out = await plan(path);
      expect(out, path).toContain("  src/gateway/gateway.test.ts");
      expect(out, path).toContain("  src/gateway/player-one-registrations/install.test.ts");
    }
  }, 240_000);

  it("runs the registration pin for every runtime change, and the boot canary only for boot code", async () => {
    const out = await plan("runtime/src/browser/locate/read.runtime.ts");
    expect(out).toContain("src/gateway/player-one-registrations/install.test.ts");
    expect(out).not.toContain("  src/gateway/gateway.test.ts");
  }, 120_000);

  it("has nothing to check for prose", async () => {
    // AGENTS.md is also the name of a workspace file, which dozens of tests mention.
    expect(await plan("AGENTS.md", "engram/inbox/note.md")).toContain("Nothing to check.");
  });

  it("drops prose from a change that also holds code", async () => {
    const out = await plan("AGENTS.md", "runtime/src/browser/locate/read.runtime.ts");
    expect(out).toContain("1 changed file(s)");
    expect(out).toContain("lint (1):");
  });

  it("runs only the CI test(s) whose path list covers a changed CI file, and skips them for unrelated scripts", async () => {
    // Battery summary is read only by ci-battery-workflow, not lane-scope or affected-tests.
    const batteryOut = await plan("scripts/ci/battery-summary.sh");
    expect(batteryOut).toContain("unit/ci-battery-workflow.test.ts");
    expect(batteryOut).not.toContain("unit/ci-lane-scope.test.ts");
    expect(batteryOut).not.toContain("unit/ci-affected-tests.test.ts");
    expect(batteryOut).not.toContain("boundaries:");

    // affected-tests.mjs is read only by ci-affected-tests.
    const affectedOut = await plan("scripts/ci/affected-tests.mjs");
    expect(affectedOut).toContain("unit/ci-affected-tests.test.ts");
    expect(affectedOut).not.toContain("unit/ci-battery-workflow.test.ts");
    expect(affectedOut).not.toContain("unit/ci-lane-scope.test.ts");

    // opaque-edges.json is read by both ci-lane-scope and ci-affected-tests.
    const opaqueOut = await plan("scripts/ci/opaque-edges.json");
    expect(opaqueOut).toContain("unit/ci-lane-scope.test.ts");
    expect(opaqueOut).toContain("unit/ci-affected-tests.test.ts");
    expect(opaqueOut).not.toContain("unit/ci-battery-workflow.test.ts");

    // Unrelated scripts/ and ops/ci-runner/ changes skip all three CI tests.
    for (const unrelated of [
      "scripts/runners/run-on.sh",
      "scripts/docs/rpc-methods-notes.json",
      "scripts/deploy/deploy-remote.sh",
      "ops/ci-runner/ci-box-slot.sh",
      "scripts/ci/ui-image-framing-smoke.sh",
    ]) {
      const out = await plan(unrelated);
      expect(out, unrelated).not.toContain("CI tests:");
      expect(out, unrelated).not.toContain("unit/ci-");
    }
  }, 240_000);

  // T-1211 (11 Dec 2026): stripping every platform-tests `ci-*` basename dropped
  // unit/ci-pr-check-workflow.test.ts and unit/ci-release-tag-on-main.test.ts on
  // workflow changes even though CI_TESTS only manages the three whole-repo CI suites.
  it("selects every workflow-reading test (runtime and platform) for a workflow-only change", async () => {
    const out = await plan(".github/workflows/pr-check-public.yml");
    for (const test of [
      "src/scripts/ci-workflow-files-parse.test.ts",
      "src/scripts/ci-workflow-runners.test.ts",
      "src/scripts/ci-pr-check-public-workflow.test.ts",
      "unit/ci-release-tag-on-main.test.ts",
      "unit/ci-battery-workflow.test.ts",
    ]) {
      expect(out, test).toContain(test);
    }
    expect(out).not.toContain("unit/ci-lane-scope.test.ts");
    expect(out).not.toContain("unit/ci-affected-tests.test.ts");

    // Editing an unlisted ci-* platform test itself must still select it.
    const testOnly = await plan("platform-tests/unit/ci-release-tag-on-main.test.ts");
    expect(testOnly).toContain("unit/ci-release-tag-on-main.test.ts");
    expect(testOnly).not.toContain("CI tests:");
  }, 120_000);

  it("says what a battery would run whole, and runs the named whole-tree tests instead", async () => {
    // The runtime reads this file from disk, so no import graph can narrow it.
    const out = await plan("runtime/assets/docs/mcp-harness/SKILL.md");
    expect(out).toContain("runtime-unit: non-module=runtime/assets/docs/mcp-harness/SKILL.md");
    expect(out).toContain("src/channels/message-log-privacy.guard.test.ts");
    expect(out).toContain("unit/tool-registry-advertised-list.test.ts");
  });

  describe("a path the rules cannot narrow adds tests, and never replaces the selection for the other paths", () => {
    // Found on 2026-11-11: with an asset named, the lane went whole and the
    // rules' hits for the source path were dropped, so 29 tests ran where 82
    // are selected, and a guard that walks every file under src went red on main.
    const source = "runtime/src/agents/compaction-cache-cut.ts";
    const asset = "runtime/assets/compaction/cache-call-instruction.md";
    const tests = (out: string): Set<string> =>
      new Set(
        out
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => /\.test\.tsx?$/.test(line)),
      );
    const missingFrom = (selected: Set<string>, wanted: Set<string>): string[] =>
      [...wanted].filter((test) => !selected.has(test));

    it("keeps everything selected for a source path when an asset is named with it", async () => {
      const alone = tests(await plan(source));
      const out = await plan(source, asset);
      const selected = tests(out);

      expect(out).toContain(`runtime-unit: non-module=${asset}`);
      expect(alone.size).toBeGreaterThan(0);
      expect(missingFrom(selected, alone)).toEqual([]);
      expect(selected.has("src/agents/pi-headless-import-graph.test.ts")).toBe(true);
      // A test only the named list brings: there with the asset, absent without it.
      expect(selected.has("src/agents/pi-embedded-runner.guard.test.ts")).toBe(true);
      expect(alone.has("src/agents/pi-embedded-runner.guard.test.ts")).toBe(false);
    }, 120_000);

    it("narrows each lane on its own, when the two lanes go whole on different paths", async () => {
      // A Dockerfile is whole for the runtime lane only, a script for the platform lane only.
      const dockerfile = "runtime/Dockerfile";
      const script = "scripts/check-landing.sh";
      const together = tests(await plan(source, dockerfile, script));

      expect(missingFrom(together, tests(await plan(source, dockerfile)))).toEqual([]);
      expect(missingFrom(together, tests(await plan(source, script)))).toEqual([]);
      // The same selection whatever order the paths are named in.
      expect([...tests(await plan(script, dockerfile, source))].toSorted()).toEqual([...together].toSorted());
    }, 240_000);

    it("sets aside a path with a space in it, which the rules name with an underscore", async () => {
      const alone = tests(await plan(source));
      const selected = tests(await plan(source, "runtime/assets/compaction/with space.md"));

      expect(missingFrom(selected, alone)).toEqual([]);
    }, 120_000);
  });

  it("never selects a platform smoke test, which needs a live runtime", async () => {
    // v4.0.25: a change to a recovery tool and its test pulled in
    // smoke/compaction-harness.test.ts, which stops at "PLAYER_ONE_URL is required".
    const out = await plan(
      "runtime/src/agents/tools/sessions/session-recovery.ts",
      "platform-tests/unit/session-delete-trash.test.ts",
      "platform-tests/smoke/compaction-harness.test.ts",
    );
    expect(out).toContain("platform whole-tree tests");
    expect(out).not.toContain("smoke/");
  });

  // A change to the system-entry catalogue gives runtime-whole-tree about 200 files, 2,300 to 3,600 cpu-seconds: on a
  // 2.6-cpu build slot that step stopped at the 15 minute limit five times on 25 Nov 2026, with no verdict. The two
  // whole-tree steps get a limit of their own; every other step keeps 15 minutes.
  it("gives the whole-tree steps a longer limit than the others, which the caller may override", async () => {
    expect(await plan("runtime/src/sessions/system-entry.ts")).toContain("step limits: 15m, the whole-tree steps 30m\n");
    const { stdout: overridden } = await execFileAsync("bash", [SCRIPT, "--list", "runtime/src/sessions/system-entry.ts"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, CHECK_LANDING_WHOLE_TREE_LIMIT: "45m" },
      maxBuffer: 16 * 1024 * 1024,
    });
    expect(overridden).toContain("step limits: 15m, the whole-tree steps 45m\n");
  }, 120_000);

  it("refuses paths and --since together", async () => {
    await expect(
      execFileAsync("bash", [SCRIPT, "--list", "--since", "HEAD", "AGENTS.md"], {
        cwd: ROOT,
        encoding: "utf8",
      }),
    ).rejects.toThrow(/name paths or --since, not both/);
  });

  // T-1203 (3 Dec 2026): #846's afl check-landing run failed because host-site.content-origin.chromium.test.ts ran on
  // the default runner image, which lacks libglib-2.0.so.0. The plan names the browser image when any *.chromium.test.ts
  // is selected, and stays on default otherwise, mirroring the pool driver's rule.
  it("reports the browser runner image when the plan includes a Chromium test, and default otherwise", async () => {
    const withChromium = await plan("runtime/src/agents/tools/host-app/supervisor.ts");
    expect(withChromium).toContain("src/agents/tools/host-site.content-origin.chromium.test.ts");
    expect(withChromium).toContain("runner image: browser\n");

    const withoutChromium = await plan("runtime/src/browser/locate/read.runtime.ts");
    expect(withoutChromium).not.toMatch(/\.chromium\.test\.tsx?/);
    expect(withoutChromium).toContain("runner image: default\n");
  }, 120_000);

  describe("plugin-sdk-dts reuse under RUN_ON_DIST_TREE", () => {
    const withFixture = async (
      fn: (ctx: {
        tmp: string;
        rtTree: string;
        run: (env?: Record<string, string | undefined>) => Promise<{ out: string; calls: string }>;
      }) => Promise<void>,
    ): Promise<void> => {
      const tmp = mkdtempSync(join(tmpdir(), "check-landing-dts-"));
      try {
        mkdirSync(join(tmp, "scripts"), { recursive: true });
        mkdirSync(join(tmp, "runtime/src"), { recursive: true });
        mkdirSync(join(tmp, "platform-tests"), { recursive: true });
        mkdirSync(join(tmp, "bin"), { recursive: true });

        copyFileSync(SCRIPT, join(tmp, "scripts/check-landing.sh"));
        copyFileSync(resolve(ROOT, "scripts/lane-scope.py"), join(tmp, "scripts/lane-scope.py"));
        writeFileSync(
          join(tmp, "scripts/test-all.sh"),
          'RUNTIME_REACH="runtime/**"\nTESTS_REACH="platform-tests/**,runtime/src/**"\n',
        );
        writeFileSync(join(tmp, "runtime/.oxlintrc.json"), '{"ignorePatterns": []}\n');
        writeFileSync(join(tmp, "runtime/src/sample.ts"), "export const sample = 1;\n");
        writeFileSync(join(tmp, "platform-tests/.gitkeep"), "");
        writeFileSync(join(tmp, ".gitignore"), "runtime/dist/\n.local/\n");

        const git = (...args: string[]): string =>
          execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
            cwd: tmp,
            encoding: "utf8",
          }).trim();
        git("init", "-q");
        git("add", "-A");
        git("commit", "-qm", "fixture");
        const rtTree = git("rev-parse", "HEAD:runtime");

        mkdirSync(join(tmp, "runtime/dist/plugin-sdk"), { recursive: true });
        writeFileSync(join(tmp, "runtime/dist/plugin-sdk/index.d.ts"), "export {};\n");

        for (const tool of ["pnpm", "npx"]) {
          const p = join(tmp, "bin", tool);
          writeFileSync(p, `#!/usr/bin/env bash\necho "${tool} $*" >> "$CALLS_LOG"\nexit 0\n`);
          chmodSync(p, 0o755);
        }

        const callsLog = join(tmp, "calls.log");
        const run = async (
          extraEnv: Record<string, string | undefined> = {},
        ): Promise<{ out: string; calls: string }> => {
          writeFileSync(callsLog, "");
          const env: NodeJS.ProcessEnv = {
            ...process.env,
            CHECK_LANDING_LOCKED: "1",
            CALLS_LOG: callsLog,
            PATH: `${join(tmp, "bin")}:${process.env.PATH ?? ""}`,
          };
          delete env.RUN_ON_DIST_TREE;
          for (const [k, v] of Object.entries(extraEnv)) {
            if (v === undefined) delete env[k];
            else env[k] = v;
          }
          const { stdout: out } = await execFileAsync("bash", [join(tmp, "scripts/check-landing.sh"), "runtime/src/sample.ts"], {
            cwd: tmp,
            encoding: "utf8",
            env,
            maxBuffer: 16 * 1024 * 1024,
          });
          return { out, calls: readFileSync(callsLog, "utf8") };
        };

        await fn({ tmp, rtTree, run });
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    };

    it("skips plugin-sdk-dts when RUN_ON_DIST_TREE matches a clean HEAD:runtime with built declarations", async () => {
      await withFixture(async ({ rtTree, run }) => {
        const { out, calls } = await run({ RUN_ON_DIST_TREE: rtTree });
        expect(out).toContain(`PASS  plugin-sdk-dts  0s (built with the dist at runtime tree ${rtTree})`);
        expect(calls).not.toContain("build:plugin-sdk:dts");
        expect(calls).toContain("oxlint");
        expect(calls).toContain("check:boundaries");
      });
    });

    it("runs plugin-sdk-dts when RUN_ON_DIST_TREE is unset, mismatched, missing dist declarations, or runtime is dirty", async () => {
      await withFixture(async ({ tmp, rtTree, run }) => {
        const unset = await run();
        expect(unset.calls).toContain("build:plugin-sdk:dts");
        expect(unset.out).not.toContain("built with the dist");

        const mismatched = await run({ RUN_ON_DIST_TREE: "0".repeat(40) });
        expect(mismatched.calls).toContain("build:plugin-sdk:dts");
        expect(mismatched.out).not.toContain("built with the dist");

        rmSync(join(tmp, "runtime/dist/plugin-sdk/index.d.ts"));
        const missingDist = await run({ RUN_ON_DIST_TREE: rtTree });
        expect(missingDist.calls).toContain("build:plugin-sdk:dts");
        expect(missingDist.out).not.toContain("built with the dist");

        writeFileSync(join(tmp, "runtime/dist/plugin-sdk/index.d.ts"), "export {};\n");
        writeFileSync(join(tmp, "runtime/src/sample.ts"), "export const sample = 2;\n");
        const dirtyTracked = await run({ RUN_ON_DIST_TREE: rtTree });
        expect(dirtyTracked.calls).toContain("build:plugin-sdk:dts");
        expect(dirtyTracked.out).not.toContain("built with the dist");

        writeFileSync(join(tmp, "runtime/src/sample.ts"), "export const sample = 1;\n");
        writeFileSync(join(tmp, "runtime/src/untracked.ts"), "export const extra = 1;\n");
        const dirtyUntracked = await run({ RUN_ON_DIST_TREE: rtTree });
        expect(dirtyUntracked.calls).toContain("build:plugin-sdk:dts");
        expect(dirtyUntracked.out).not.toContain("built with the dist");
      });
    });
  });
});

const REPO_TOP_DIRS = "(?:\\.github|scripts|ops|runtime|platform-tests|fixtures|packages|ui|services)";

function parseCiTestConfig(scriptText: string): {
  ciTests: string[];
  ciTestPaths: Record<string, string[]>;
} {
  const arrMatch = /^CI_TESTS=\(([\s\S]*?)^\)/m.exec(scriptText);
  if (!arrMatch) throw new Error("could not find CI_TESTS=(...) in scripts/check-landing.sh");
  const ciTests = arrMatch[1]!.trim().split(/\s+/).filter(Boolean);

  const jsonMatch = /<<'CI_PATHS_EOF'[^\n]*\n([\s\S]*?)\nCI_PATHS_EOF/m.exec(scriptText);
  if (!jsonMatch) throw new Error("could not find CI_TEST_PATHS_JSON heredoc in scripts/check-landing.sh");
  const ciTestPaths = JSON.parse(jsonMatch[1]!) as Record<string, string[]>;
  return { ciTests, ciTestPaths };
}

function globToRegExp(glob: string): RegExp {
  let re = "^";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      re += "[^/]*";
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`${re}$`);
}

function stripComments(source: string): string {
  // Replace comments while preserving quoted string literals.
  return source.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (match, str: string | undefined) => (str ? match : " "),
  );
}

type ReadRef = { path: string; isDir: boolean };

function extractCiPathReads(source: string, testRelPath: string): ReadRef[] {
  const code = stripComments(source);
  const refs = new Map<string, ReadRef>();
  const add = (raw: string, isDir = false) => {
    const clean = posix.normalize(raw).replace(/^\.\//, "").replace(/\/$/, "");
    if (!clean || clean.startsWith("..") || clean.endsWith("/node_modules") || clean === "node_modules") {
      return;
    }
    const prev = refs.get(clean);
    refs.set(clean, { path: clean, isDir: Boolean(prev?.isDir || isDir) });
  };

  // 1. Relative imports from the test file itself (e.g. ../helpers/battery-env.js).
  const testDir = dirname(testRelPath);
  for (const m of code.matchAll(/\bfrom\s+["'](\.[^"']+)["']/g)) {
    const joined = posix.normalize(posix.join(testDir, m[1]!));
    const tsCandidate = joined.replace(/\.js$/, ".ts");
    add(existsSync(resolve(ROOT, tsCandidate)) ? tsCandidate : joined, false);
  }

  // 2. join(ROOT, "...") and resolve(ROOT, "...") literal path reads.
  for (const m of code.matchAll(/\b(?:join|resolve)\(\s*(?:ROOT|repoRoot)\s*,([^)]+)\)/g)) {
    const before = code.slice(Math.max(0, m.index! - 24), m.index!);
    if (/\bcwd\s*:\s*$/.test(before)) continue;
    const rawArgs = m[1]!
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const literalSegments: string[] = [];
    let allLiterals = true;
    for (const arg of rawArgs) {
      const lit = /^["'`]([^"'`$]+)["'`]$/.exec(arg);
      if (lit) {
        literalSegments.push(lit[1]!);
      } else {
        allLiterals = false;
        break;
      }
    }
    if (literalSegments.length === 0) continue;
    if (!allLiterals) continue;
    const rel = literalSegments.join("/");
    const fullPath = resolve(ROOT, rel);
    const isDir =
      /\b(?:readdirSync|readdir)\(\s*$/.test(before) || (existsSync(fullPath) && statSync(fullPath).isDirectory());
    add(rel, isDir);
  }

  // 3. Loops feeding literal path arrays into join(ROOT, <var>).
  for (const m of code.matchAll(/for\s*\(\s*const\s+(\w+)\s+of\s*\[([\s\S]*?)\]\s*\)/g)) {
    const varName = m[1]!;
    if (!new RegExp(`\\b(?:join|resolve)\\(\\s*(?:ROOT|repoRoot)\\s*,\\s*${varName}\\b`).test(code)) {
      continue;
    }
    for (const s of m[2]!.matchAll(/["']([^"']+)["']/g)) {
      add(s[1]!, false);
    }
  }

  // 4. execFileSync / spawnSync with cwd: join(ROOT, "<dir>") invoking a repo script.
  for (const m of code.matchAll(
    /\b(?:execFileSync|execFile|spawnSync|spawn)\(\s*["'][^"']+["']\s*,\s*\[\s*["']([^"']+)["'][\s\S]{0,160}?cwd\s*:\s*(?:join|resolve)\(\s*(?:ROOT|repoRoot)\s*,\s*["']([^"']+)["']\s*\)/g,
  )) {
    const scriptArg = m[1]!;
    const cwdRel = m[2]!;
    if (!scriptArg.startsWith("-")) {
      add(posix.join(cwdRel, scriptArg), false);
    }
  }

  // 5. Direct fs / glob calls taking a repo-relative string literal or glob.
  const directFns =
    "readFileSync|readFile|readdirSync|readdir|existsSync|statSync|lstatSync|accessSync|openSync|cpSync|globSync|glob";
  const directRe = new RegExp(`\\b(${directFns})\\(\\s*["'\`](${REPO_TOP_DIRS}/[^"'\`$]+)["'\`]`, "g");
  for (const m of code.matchAll(directRe)) {
    const fn = m[1]!;
    const raw = m[2]!;
    add(raw, fn === "readdirSync" || fn === "readdir");
  }

  return [...refs.values()];
}

function isReadCovered(ref: ReadRef, patterns: string[]): boolean {
  if (ref.path.includes("*") || ref.path.includes("?")) {
    // A glob read (e.g. globSync("scripts/runners/*.sh")) must be matched by a pattern covering its literal base or identical glob.
    return patterns.some(
      (p) => p === ref.path || (p.endsWith("/**") && globToRegExp(p).test(ref.path.replace(/\*+/g, "x"))),
    );
  }
  if (ref.isDir) {
    // A directory scan requires a wildcard glob inside or above that directory, not merely one sibling file.
    const prefix = `${ref.path}/`;
    return patterns.some((p) => {
      const hasWildcard = p.includes("*") || p.includes("?");
      if (!hasWildcard) return false;
      if (p.startsWith(prefix)) return true;
      return globToRegExp(p).test(`${prefix}__any__`);
    });
  }
  return patterns.some((p) => globToRegExp(p).test(ref.path));
}

function findUncoveredCiReads(source: string, testRelPath: string, patterns: string[]): string[] {
  return extractCiPathReads(source, testRelPath)
    .filter((ref) => !isReadCovered(ref, patterns))
    .map((ref) => (ref.isDir ? `${ref.path}/` : ref.path))
    .toSorted();
}

describe("check-landing CI_TEST_PATHS_JSON guard", () => {
  const scriptText = readFileSync(SCRIPT, "utf8");
  const { ciTests, ciTestPaths } = parseCiTestConfig(scriptText);

  it("maps every CI_TESTS entry 1:1 and includes each test file in its own list", () => {
    expect(Object.keys(ciTestPaths).toSorted()).toEqual([...ciTests].toSorted());
    for (const test of ciTests) {
      const patterns = ciTestPaths[test]!;
      expect(patterns.length, test).toBeGreaterThan(0);
      expect(
        isReadCovered({ path: `platform-tests/${test}`, isDir: false }, patterns),
        `${test} must cover itself`,
      ).toBe(true);
    }
  });

  it("covers every repo path read by each CI test file", () => {
    for (const test of ciTests) {
      const rel = `platform-tests/${test}`;
      const source = readFileSync(resolve(ROOT, rel), "utf8");
      const uncovered = findUncoveredCiReads(source, rel, ciTestPaths[test]!);
      expect(uncovered, `${rel} reads paths outside CI_TEST_PATHS_JSON`).toEqual([]);
    }
  });

  it("fails when a CI test reads a path, directory or glob outside its listed patterns", () => {
    const patterns = ciTestPaths["unit/ci-battery-workflow.test.ts"]!;
    const rel = "platform-tests/unit/ci-battery-workflow.test.ts";

    expect(
      findUncoveredCiReads('const x = readFileSync(join(ROOT, "scripts/new-unlisted.sh"), "utf8");', rel, patterns),
    ).toEqual(["scripts/new-unlisted.sh"]);

    // Directory scan must fail even when one specific file in that directory (box.conf.example) is listed.
    expect(findUncoveredCiReads('readdirSync(join(ROOT, "ops/ci-runner"));', rel, patterns)).toEqual([
      "ops/ci-runner/",
    ]);

    expect(findUncoveredCiReads('globSync("scripts/runners/*.sh");', rel, patterns)).toEqual(["scripts/runners/*.sh"]);

    expect(findUncoveredCiReads('readFileSync("scripts/secret-scan.mjs", "utf8");', rel, patterns)).toEqual([
      "scripts/secret-scan.mjs",
    ]);

    // Listed reads stay clean.
    expect(
      findUncoveredCiReads(
        'readFileSync(join(ROOT, "scripts/ci/battery-summary.sh"), "utf8"); readdirSync(join(ROOT, ".github/workflows"));',
        rel,
        patterns,
      ),
    ).toEqual([]);
  });
});
