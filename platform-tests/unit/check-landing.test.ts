/**
 * scripts/check-landing.sh is the one command a session runs before landing
 * runtime or platform-test code, so what it selects is pinned here through its
 * dry run. The v4.0.18 tag battery (run 41521990877) failed on whole-tree checks
 * that `vitest related` cannot see: the first case names them.
 */
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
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
    expect(lintOf(plan("runtime/assets/apps/arc-live/app.js", "runtime/assets/apps/arc-live/model.js"))).toBe("lint (0):\n");
    expect(lintOf(plan("runtime/assets/apps/arc-live/app.js", "runtime/src/browser/locate/read.runtime.ts"))).toBe(
      "lint (1):\n  src/browser/locate/read.runtime.ts\n",
    );
    // A pattern is taken from runtime/ only: skills/ is runtime/skills/, and src/agents/skills/ is still linted.
    expect(lintOf(plan("runtime/src/agents/skills/bundled-dir.ts"))).toBe("lint (1):\n  src/agents/skills/bundled-dir.ts\n");
  }, 120_000);

  // A-1125-33 (25 Nov 2026): two reds reached main that only a full boot shows, and the battery's full-boot lane was the
  // first to see them: a first-start config write (#228, gateway/server.impl.ts) and a tool factory count left stale
  // (gateway/player-one-registrations). Every other step boots the minimal gateway.
  it("runs the boot canaries under a full boot for a change to gateway boot, the tool registry or config loading", () => {
    for (const path of [
      "runtime/src/gateway/server.impl.ts",
      "runtime/src/gateway/turn-limit-seed.ts",
      "runtime/src/gateway/player-one-registrations/registration-order.json",
      "runtime/src/config/io.ts",
    ]) {
      const out = plan(path);
      expect(out, path).toContain("full-boot tests (");
      expect(out, path).toContain("PLAYER_ONE_TEST_MINIMAL_GATEWAY=0");
      expect(out, path).toContain("  src/gateway/gateway.test.ts");
    }
  }, 240_000);

  it("adds a changed gateway test to the full boot, and runs no full boot for other source", () => {
    const withTest = plan("runtime/src/gateway/server.impl.ts", "runtime/src/gateway/boot-jobs.test.ts");
    expect(withTest.slice(withTest.indexOf("full-boot tests ("))).toContain("src/gateway/boot-jobs.test.ts");
    expect(plan("runtime/src/browser/locate/read.runtime.ts")).not.toContain("full-boot tests");
  }, 120_000);

  it("pins the core registration surface for every runtime change", () => {
    expect(plan("runtime/src/browser/locate/read.runtime.ts")).toContain(
      "src/gateway/player-one-registrations/install.test.ts",
    );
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

  it("refuses paths and --since together", () => {
    expect(() =>
      execFileSync("bash", [SCRIPT, "--list", "--since", "HEAD", "AGENTS.md"], {
        cwd: ROOT,
        encoding: "utf8",
        stdio: "pipe",
      }),
    ).toThrow(/name paths or --since, not both/);
  });
});
