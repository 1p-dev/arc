import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { evaluateShellAllowlist, resolveAllowAlwaysPatterns } from "./exec-approvals-allowlist.js";
import { analyzeShellCommand, buildEnforcedShellCommand } from "./exec-approvals-analysis.js";
import { makePathEnv, makeTempDir } from "./exec-approvals-test-helpers.js";
import { resolveCommandResolutionFromArgv } from "./exec-command-resolution.js";
import { isExecAffectingEnvVarName } from "./host-env-security.js";

// mai, 2026-09-27: `TZ=Europe/Malta date` asked for approval because the
// parser read `TZ=Europe/Malta` as the program. A POSIX shell reads leading
// `NAME=value` words as the program's environment; the program is `date`.

const posixOnly = process.platform === "win32" ? it.skip : it;

describe("leading shell assignments", () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  let datePath: string;

  beforeEach(() => {
    dir = makeTempDir();
    for (const name of ["date", "git", "bash"]) {
      fs.writeFileSync(path.join(dir, name), "#!/bin/sh\n", { mode: 0o755 });
    }
    datePath = path.join(dir, "date");
    env = makePathEnv(dir);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const evaluate = (command: string, extra: { allowlist?: { pattern: string }[] } = {}) =>
    evaluateShellAllowlist({
      command,
      allowlist: extra.allowlist ?? [],
      safeBins: new Set(),
      cwd: dir,
      env,
      platform: "linux",
      everydayPrograms: true,
    });

  describe("the program a shell segment runs", () => {
    posixOnly("is the word after the assignments", () => {
      const resolution = resolveCommandResolutionFromArgv(["TZ=Europe/Malta", "date", "+%H:%M"], dir, env, {
        shellAssignments: true,
      });
      expect(resolution?.execution.rawExecutable).toBe("date");
      expect(resolution?.execution.resolvedPath).toBe(datePath);
      expect(resolution?.effectiveArgv).toEqual(["date", "+%H:%M"]);
      expect(resolution?.envAssignments).toEqual(["TZ=Europe/Malta"]);
      expect(resolution?.policyBlocked).toBe(false);
      expect(resolution?.blockedEnvAssignment).toBeUndefined();
    });

    it("stays the first word for an argv command, which has no assignment syntax", () => {
      const resolution = resolveCommandResolutionFromArgv(["TZ=Europe/Malta", "date"], dir, env);
      expect(resolution?.execution.rawExecutable).toBe("TZ=Europe/Malta");
      expect(resolution?.envAssignments).toBeUndefined();
    });

    it("is nothing when the segment only assigns", () => {
      expect(resolveCommandResolutionFromArgv(["FOO=1", "BAR=2"], dir, env, { shellAssignments: true })).toBeNull();
    });
  });

  describe("under Most things", () => {
    posixOnly("runs an everyday program behind a harmless assignment without asking", () => {
      for (const command of [
        "TZ=Europe/Malta date",
        'TZ="Europe/Malta" date "+%Y-%m-%d %H:%M"',
        "TZ=Europe/Malta LC_ALL=C date +%A",
        "date && TZ=Europe/Malta date '+%H:%M %Z'",
        "GIT_TERMINAL_PROMPT=0 git status | date",
      ]) {
        const result = evaluate(command);
        expect(result.analysisOk, command).toBe(true);
        expect(result.allowlistSatisfied, command).toBe(true);
      }
    });

    posixOnly("asks when an assignment can change what runs, per the host environment policy", () => {
      for (const assignment of [
        "LD_PRELOAD=/tmp/evil.so",
        "LD_LIBRARY_PATH=/tmp",
        "PATH=/tmp/bin",
        "NODE_OPTIONS=--require=/tmp/evil.js",
        "DYLD_INSERT_LIBRARIES=/tmp/evil.dylib",
        "BASH_ENV=/tmp/evil.sh",
        "GIT_SSH_COMMAND=/tmp/evil",
      ]) {
        const command = `TZ=Europe/Malta ${assignment} date`;
        const result = evaluate(command);
        expect(result.analysisOk, command).toBe(true);
        expect(result.allowlistSatisfied, command).toBe(false);
        expect(result.segmentSatisfiedBy, command).toEqual([null]);
        expect(result.segments[0]?.resolution?.blockedEnvAssignment, command).toBe(assignment);
      }
    });

    posixOnly("asks for a blocked assignment even when the program is on the agent's list", () => {
      const result = evaluate("LD_PRELOAD=/tmp/evil.so date", { allowlist: [{ pattern: datePath }] });
      expect(result.allowlistSatisfied).toBe(false);
    });
  });

  describe("Always", () => {
    posixOnly("keeps the program behind the assignment, and nothing for a blocked one", () => {
      const keep = (command: string) => {
        const analysis = analyzeShellCommand({ command, cwd: dir, env, platform: "linux" });
        expect(analysis.ok, command).toBe(true);
        return resolveAllowAlwaysPatterns({ segments: analysis.segments, cwd: dir, env, platform: "linux" });
      };
      expect(keep("TZ=UTC date")).toEqual([datePath]);
      // The shell wrapper is seen through as it is without the assignment.
      expect(keep('TZ=UTC bash -c "git status"')).toEqual([path.join(dir, "git")]);
      expect(keep("LD_PRELOAD=/tmp/evil.so date")).toEqual([]);
    });
  });

  describe("the command that runs once allowed", () => {
    posixOnly("keeps the assignment, so the program still sees it", () => {
      const command = "TZ=XYZ-9 date +%z";
      const realEnv = { PATH: "/usr/bin:/bin" };
      const analysis = analyzeShellCommand({ command, cwd: "/tmp", env: realEnv, platform: "linux" });
      expect(analysis.ok).toBe(true);
      const enforced = buildEnforcedShellCommand({ command, segments: analysis.segments, platform: "linux" });
      expect(enforced.ok).toBe(true);
      expect(enforced.command).toMatch(/^TZ='XYZ-9' '[^']*\/date' '\+%z'$/);
      // POSIX TZ `XYZ-9` is nine hours east of UTC, with no tz database needed.
      const out = execFileSync("/bin/sh", ["-c", enforced.command ?? ""], {
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin" },
      });
      expect(out.trim()).toBe("+0900");
    });
  });
});

describe("isExecAffectingEnvVarName", () => {
  it("names what the host environment policy refuses, and PATH", () => {
    for (const name of ["PATH", "LD_PRELOAD", "LD_LIBRARY_PATH", "NODE_OPTIONS", "DYLD_INSERT_LIBRARIES", "HOME"]) {
      expect(isExecAffectingEnvVarName(name), name).toBe(true);
    }
  });

  it("leaves the everyday ones alone", () => {
    for (const name of ["TZ", "LANG", "LC_ALL", "NO_COLOR", "GIT_TERMINAL_PROMPT", "DEBUG"]) {
      expect(isExecAffectingEnvVarName(name), name).toBe(false);
    }
  });
});
