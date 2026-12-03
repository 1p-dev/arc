/**
 * scripts/check-landing.sh is the one command a session runs before landing
 * runtime or platform-test code, so what it selects is pinned here through its
 * dry run. The v4.0.18 tag battery (run 41521990877) failed on whole-tree checks
 * that `vitest related` cannot see: the first case names them.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// vitest runs this suite with platform-tests/ as the working directory.
const ROOT = resolve(process.cwd(), "..");

const SCRIPT = resolve(ROOT, "scripts/check-landing.sh");

// The plugin SDK's declaration build runs TypeScript 5.9 and emits declarations, so
// it fails on code tsgo (TypeScript 7) passes: on 2026-11-17 four `for await` loops
// over a fetch body stopped the runtime build on main with tsgo green.
const DTS = "plugin-sdk-dts: pnpm --dir runtime build:plugin-sdk:dts";

const plan = (...paths: string[]): string =>
  execFileSync("bash", [SCRIPT, "--list", ...paths], { cwd: ROOT, encoding: "utf8" });

describe("check-landing", () => {
  it("runs the boundaries, lint and the tests that walk the tree for a runtime source file", () => {
    const out = plan("runtime/src/browser/locate/read.runtime.ts");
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

  it("runs the declaration build for the runtime's TypeScript config, and not for a test file alone", () => {
    // A test is not in the declaration build's program; the config decides how it compiles.
    expect(plan("runtime/tsconfig.json")).toContain(DTS);
    expect(plan("runtime/src/browser/locate/decide.test.ts")).not.toContain(DTS);
  }, 120_000);

  it("runs the boundaries chain, with the RPC reference's check, for every file the generator reads", () => {
    // Nothing ran the RPC reference's check, and by 2026-11-18 the page was 29
    // methods behind the code. It is in the runtime's `check` chain now
    // (check:rpc-methods-doc), which the boundaries step runs: also for a test
    // or a JSON file the generator reads, not only a handler's source.
    for (const path of [
      "runtime/src/voice/telephony/admin-methods.ts",
      "runtime/src/gateway/server-methods-list.test.ts",
      "runtime/src/gateway/player-one-registrations/registration-order.json",
    ]) {
      expect(plan(path), path).toContain("boundaries: pnpm --dir runtime check:boundaries");
    }
  }, 120_000);

  it("leaves out of lint what oxlint itself ignores, and keeps the rest", () => {
    // An app's own scripts (runtime/assets/) are in oxlint's ignorePatterns: a lint list of only those made oxlint
    // say "No files found to lint" and fail the landing (A-1123-01, 25 Nov 2026).
    const lintOf = (out: string): string => out.slice(out.indexOf("lint ("), out.indexOf("runtime whole-tree tests"));
    expect(lintOf(plan("runtime/assets/apps/arc-live/app.js", "runtime/assets/apps/arc-live/model.js"))).toBe(
      "lint (0):\n",
    );
    expect(lintOf(plan("runtime/assets/apps/arc-live/app.js", "runtime/src/browser/locate/read.runtime.ts"))).toBe(
      "lint (1):\n  src/browser/locate/read.runtime.ts\n",
    );
    // A pattern is taken from runtime/ only: skills/ is runtime/skills/, and src/agents/skills/ is still linted.
    expect(lintOf(plan("runtime/src/agents/skills/bundled-dir.ts"))).toBe(
      "lint (1):\n  src/agents/skills/bundled-dir.ts\n",
    );
  }, 120_000);

  // A-1125-33 (25 Nov 2026): two reds reached main and were first seen by the battery's gateway lanes: a first-start
  // config write (#228, gateway/server.impl.ts) broke the wizard test, and a tool factory count was left stale
  // (gateway/player-one-registrations). Both tests import what they check, so the rules never selected them.
  it("runs the boot canaries for a change to gateway boot, the tool registry or config loading", () => {
    for (const path of [
      "runtime/src/gateway/server.impl.ts",
      "runtime/src/gateway/turn-limit-seed.ts",
      "runtime/src/gateway/player-one-registrations/registration-order.json",
      "runtime/src/config/io.ts",
    ]) {
      const out = plan(path);
      expect(out, path).toContain("  src/gateway/gateway.test.ts");
      expect(out, path).toContain("  src/gateway/player-one-registrations/install.test.ts");
    }
  }, 240_000);

  it("runs the registration pin for every runtime change, and the boot canary only for boot code", () => {
    const out = plan("runtime/src/browser/locate/read.runtime.ts");
    expect(out).toContain("src/gateway/player-one-registrations/install.test.ts");
    expect(out).not.toContain("  src/gateway/gateway.test.ts");
  }, 120_000);

  it("has nothing to check for prose", () => {
    // AGENTS.md is also the name of a workspace file, which dozens of tests mention.
    expect(plan("AGENTS.md", "engram/inbox/note.md")).toContain("Nothing to check.");
  });

  it("drops prose from a change that also holds code", () => {
    const out = plan("AGENTS.md", "runtime/src/browser/locate/read.runtime.ts");
    expect(out).toContain("1 changed file(s)");
    expect(out).toContain("lint (1):");
  });

  it("runs the CI tests, and no runtime boundaries, for a CI script", () => {
    const out = plan("scripts/ci/battery-summary.sh");
    expect(out).toContain("unit/ci-battery-workflow.test.ts");
    expect(out).not.toContain("boundaries:");
  });

  it("says what a battery would run whole, and runs the named whole-tree tests instead", () => {
    // The runtime reads this file from disk, so no import graph can narrow it.
    const out = plan("runtime/assets/docs/mcp-harness/SKILL.md");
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

    it("keeps everything selected for a source path when an asset is named with it", () => {
      const alone = tests(plan(source));
      const out = plan(source, asset);
      const selected = tests(out);

      expect(out).toContain(`runtime-unit: non-module=${asset}`);
      expect(alone.size).toBeGreaterThan(0);
      expect(missingFrom(selected, alone)).toEqual([]);
      expect(selected.has("src/agents/pi-headless-import-graph.test.ts")).toBe(true);
      // A test only the named list brings: there with the asset, absent without it.
      expect(selected.has("src/agents/pi-embedded-runner.guard.test.ts")).toBe(true);
      expect(alone.has("src/agents/pi-embedded-runner.guard.test.ts")).toBe(false);
    }, 120_000);

    it("narrows each lane on its own, when the two lanes go whole on different paths", () => {
      // A Dockerfile is whole for the runtime lane only, a script for the platform lane only.
      const dockerfile = "runtime/Dockerfile";
      const script = "scripts/check-landing.sh";
      const together = tests(plan(source, dockerfile, script));

      expect(missingFrom(together, tests(plan(source, dockerfile)))).toEqual([]);
      expect(missingFrom(together, tests(plan(source, script)))).toEqual([]);
      // The same selection whatever order the paths are named in.
      expect([...tests(plan(script, dockerfile, source))].toSorted()).toEqual([...together].toSorted());
    }, 240_000);

    it("sets aside a path with a space in it, which the rules name with an underscore", () => {
      const alone = tests(plan(source));
      const selected = tests(plan(source, "runtime/assets/compaction/with space.md"));

      expect(missingFrom(selected, alone)).toEqual([]);
    }, 120_000);
  });

  it("never selects a platform smoke test, which needs a live runtime", () => {
    // v4.0.25: a change to a recovery tool and its test pulled in
    // smoke/compaction-harness.test.ts, which stops at "PLAYER_ONE_URL is required".
    const out = plan(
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
  it("gives the whole-tree steps a longer limit than the others, which the caller may override", () => {
    expect(plan("runtime/src/sessions/system-entry.ts")).toContain("step limits: 15m, the whole-tree steps 30m\n");
    const overridden = execFileSync("bash", [SCRIPT, "--list", "runtime/src/sessions/system-entry.ts"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, CHECK_LANDING_WHOLE_TREE_LIMIT: "45m" },
    });
    expect(overridden).toContain("step limits: 15m, the whole-tree steps 45m\n");
  }, 120_000);

  it("refuses paths and --since together", () => {
    expect(() =>
      execFileSync("bash", [SCRIPT, "--list", "--since", "HEAD", "AGENTS.md"], {
        cwd: ROOT,
        encoding: "utf8",
        stdio: "pipe",
      }),
    ).toThrow(/name paths or --since, not both/);
  });

  // T-1203 (3 Dec 2026): #846's afl check-landing run failed because host-site.content-origin.chromium.test.ts ran on
  // the default runner image, which lacks libglib-2.0.so.0. The plan names the browser image when any *.chromium.test.ts
  // is selected, and stays on default otherwise, mirroring the pool driver's rule.
  it("reports the browser runner image when the plan includes a Chromium test, and default otherwise", () => {
    const withChromium = plan("runtime/src/agents/tools/host-app/supervisor.ts");
    expect(withChromium).toContain("src/agents/tools/host-site.content-origin.chromium.test.ts");
    expect(withChromium).toContain("runner image: browser\n");

    const withoutChromium = plan("runtime/src/browser/locate/read.runtime.ts");
    expect(withoutChromium).not.toMatch(/\.chromium\.test\.tsx?/);
    expect(withoutChromium).toContain("runner image: default\n");
  }, 120_000);

  describe("plugin-sdk-dts reuse under RUN_ON_DIST_TREE", () => {
    const withFixture = (fn: (ctx: {
      tmp: string;
      rtTree: string;
      run: (env?: Record<string, string | undefined>) => { out: string; calls: string };
    }) => void): void => {
      const tmp = mkdtempSync(join(tmpdir(), "check-landing-dts-"));
      try {
        mkdirSync(join(tmp, "scripts"), { recursive: true });
        mkdirSync(join(tmp, "runtime/src"), { recursive: true });
        mkdirSync(join(tmp, "platform-tests"), { recursive: true });
        mkdirSync(join(tmp, "bin"), { recursive: true });

        copyFileSync(SCRIPT, join(tmp, "scripts/check-landing.sh"));
        copyFileSync(resolve(ROOT, "scripts/lane-scope.py"), join(tmp, "scripts/lane-scope.py"));
        writeFileSync(join(tmp, "scripts/test-all.sh"), 'RUNTIME_REACH="runtime/**"\nTESTS_REACH="platform-tests/**,runtime/src/**"\n');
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
        const run = (extraEnv: Record<string, string | undefined> = {}): { out: string; calls: string } => {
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
          const out = execFileSync("bash", [join(tmp, "scripts/check-landing.sh"), "runtime/src/sample.ts"], {
            cwd: tmp,
            encoding: "utf8",
            env,
          });
          return { out, calls: readFileSync(callsLog, "utf8") };
        };

        fn({ tmp, rtTree, run });
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    };

    it("skips plugin-sdk-dts when RUN_ON_DIST_TREE matches a clean HEAD:runtime with built declarations", () => {
      withFixture(({ rtTree, run }) => {
        const { out, calls } = run({ RUN_ON_DIST_TREE: rtTree });
        expect(out).toContain(`PASS  plugin-sdk-dts  0s (built with the dist at runtime tree ${rtTree})`);
        expect(calls).not.toContain("build:plugin-sdk:dts");
        expect(calls).toContain("oxlint");
        expect(calls).toContain("check:boundaries");
      });
    });

    it("runs plugin-sdk-dts when RUN_ON_DIST_TREE is unset, mismatched, missing dist declarations, or runtime is dirty", () => {
      withFixture(({ tmp, rtTree, run }) => {
        const unset = run();
        expect(unset.calls).toContain("build:plugin-sdk:dts");
        expect(unset.out).not.toContain("built with the dist");

        const mismatched = run({ RUN_ON_DIST_TREE: "0".repeat(40) });
        expect(mismatched.calls).toContain("build:plugin-sdk:dts");
        expect(mismatched.out).not.toContain("built with the dist");

        rmSync(join(tmp, "runtime/dist/plugin-sdk/index.d.ts"));
        const missingDist = run({ RUN_ON_DIST_TREE: rtTree });
        expect(missingDist.calls).toContain("build:plugin-sdk:dts");
        expect(missingDist.out).not.toContain("built with the dist");

        writeFileSync(join(tmp, "runtime/dist/plugin-sdk/index.d.ts"), "export {};\n");
        writeFileSync(join(tmp, "runtime/src/sample.ts"), "export const sample = 2;\n");
        const dirtyTracked = run({ RUN_ON_DIST_TREE: rtTree });
        expect(dirtyTracked.calls).toContain("build:plugin-sdk:dts");
        expect(dirtyTracked.out).not.toContain("built with the dist");

        writeFileSync(join(tmp, "runtime/src/sample.ts"), "export const sample = 1;\n");
        writeFileSync(join(tmp, "runtime/src/untracked.ts"), "export const extra = 1;\n");
        const dirtyUntracked = run({ RUN_ON_DIST_TREE: rtTree });
        expect(dirtyUntracked.calls).toContain("build:plugin-sdk:dts");
        expect(dirtyUntracked.out).not.toContain("built with the dist");
      });
    });
  });
});
