import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { matchAllowlist, matchBlockedProgram, type ExecAllowlistEntry } from "./exec-approvals.js";

describe("exec allowlist matching", () => {
  const baseResolution = {
    rawExecutable: "rg",
    resolvedPath: "/opt/homebrew/bin/rg",
    executableName: "rg",
  };

  it("handles wildcard and path matching semantics", () => {
    const cases: Array<{ entries: ExecAllowlistEntry[]; expectedPattern: string | null }> = [
      // A bare name matches only through a PATH lookup (#794 ruling), and
      // /opt/homebrew/bin is not on this test's PATH.
      { entries: [{ pattern: "RG" }], expectedPattern: null },
      { entries: [{ pattern: "/opt/**/rg" }], expectedPattern: "/opt/**/rg" },
      { entries: [{ pattern: "/opt/*/rg" }], expectedPattern: null },
    ];
    for (const testCase of cases) {
      const match = matchAllowlist(testCase.entries, baseResolution, { env: { PATH: "/usr/bin" } });
      expect(match?.pattern ?? null).toBe(testCase.expectedPattern);
    }
  });

  it("matches bare wildcard patterns against arbitrary resolved executables", () => {
    expect(matchAllowlist([{ pattern: "*" }], baseResolution)?.pattern).toBe("*");
    expect(
      matchAllowlist([{ pattern: "*" }], {
        rawExecutable: "python3",
        resolvedPath: "/usr/bin/python3",
        executableName: "python3",
      })?.pattern,
    ).toBe("*");
  });

  it("matches absolute paths containing regex metacharacters literally", () => {
    const plusPathCases = ["/usr/bin/g++", "/usr/bin/clang++"];
    for (const candidatePath of plusPathCases) {
      const match = matchAllowlist([{ pattern: candidatePath }], {
        rawExecutable: candidatePath,
        resolvedPath: candidatePath,
        executableName: candidatePath.split("/").at(-1) ?? candidatePath,
      });
      expect(match?.pattern).toBe(candidatePath);
    }

    expect(
      matchAllowlist([{ pattern: "/usr/bin/*++" }], {
        rawExecutable: "/usr/bin/g++",
        resolvedPath: "/usr/bin/g++",
        executableName: "g++",
      })?.pattern,
    ).toBe("/usr/bin/*++");
    expect(
      matchAllowlist([{ pattern: "/opt/builds/tool[1](stable)" }], {
        rawExecutable: "/opt/builds/tool[1](stable)",
        resolvedPath: "/opt/builds/tool[1](stable)",
        executableName: "tool[1](stable)",
      })?.pattern,
    ).toBe("/opt/builds/tool[1](stable)");
  });
});

/**
 * "Can this computer use Python?" is per program, not per path (operator
 * ruling, 2026-09-24): a bare program name allows that program wherever a PATH
 * lookup finds it, and blocks it however it is invoked. An old absolute-path
 * entry still matches, and also the same program reached another way.
 */
describe.skipIf(process.platform === "win32")("program-name entries", () => {
  function makeProgram(dir: string, name: string): string {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    fs.writeFileSync(file, "#!/bin/sh\n");
    fs.chmodSync(file, 0o755);
    return file;
  }
  const resolutionOf = (file: string, raw = path.basename(file)) => ({
    rawExecutable: raw,
    resolvedPath: file,
    executableName: path.basename(file),
  });

  it("allows a bare program name wherever a PATH lookup finds it", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-name-"));
    const rsync = makeProgram(path.join(root, "bin"), "rsync");
    const entries: ExecAllowlistEntry[] = [{ pattern: "rsync" }];

    expect(matchAllowlist(entries, resolutionOf(rsync), { env: { PATH: path.join(root, "bin") } })).toBe(entries[0]);
    expect(matchAllowlist(entries, resolutionOf(rsync), { env: { PATH: "/nonexistent" } })).toBeNull();
  });

  it("does not let a bare name allow a same-named file outside PATH", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-name-"));
    const planted = makeProgram(path.join(root, "workspace"), "rsync");

    expect(
      matchAllowlist([{ pattern: "rsync" }], resolutionOf(planted, "./rsync"), {
        env: { PATH: path.join(root, "bin") },
      }),
    ).toBeNull();
  });

  it("keeps an old absolute-path entry, and matches the same program by name on PATH", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-name-"));
    const stored = makeProgram(path.join(root, "usr-bin"), "node");
    const moved = makeProgram(path.join(root, "usr-local-bin"), "node");
    const entries: ExecAllowlistEntry[] = [{ pattern: stored }];

    expect(matchAllowlist(entries, resolutionOf(stored), { env: { PATH: path.join(root, "usr-bin") } })).toBe(
      entries[0],
    );
    expect(matchAllowlist(entries, resolutionOf(moved), { env: { PATH: path.join(root, "usr-local-bin") } })).toBe(
      entries[0],
    );
  });

  it("matches an old entry through a symlinked alias of its path", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-name-"));
    const real = makeProgram(path.join(root, "usr", "bin"), "ssh");
    fs.symlinkSync(path.join(root, "usr", "bin"), path.join(root, "bin"));

    expect(
      matchAllowlist([{ pattern: real }], resolutionOf(path.join(root, "bin", "ssh"), path.join(root, "bin", "ssh")), {
        env: { PATH: "/nonexistent" },
      }),
    ).not.toBeNull();
  });

  it("never lets a blocked entry allow anything", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-name-"));
    const rsync = makeProgram(path.join(root, "bin"), "rsync");

    expect(
      matchAllowlist([{ pattern: "rsync", blocked: true }], resolutionOf(rsync), {
        env: { PATH: path.join(root, "bin") },
      }),
    ).toBeNull();
  });

  it("blocks a program by name however it is invoked", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-name-"));
    const onPath = makeProgram(path.join(root, "bin"), "rsync");
    const elsewhere = makeProgram(path.join(root, "workspace"), "rsync");
    const blocked: ExecAllowlistEntry[] = [{ pattern: "rsync", blocked: true }];

    expect(matchBlockedProgram(blocked, resolutionOf(onPath))).toBe(blocked[0]);
    expect(matchBlockedProgram(blocked, resolutionOf(elsewhere, "./rsync"))).toBe(blocked[0]);
    expect(matchBlockedProgram([{ pattern: "rsync" }], resolutionOf(onPath))).toBeNull();
    // A blocked path blocks that program by name too: blocking errs broad.
    expect(
      matchBlockedProgram([{ pattern: onPath, blocked: true }], resolutionOf(elsewhere, "./rsync")),
    ).not.toBeNull();
  });
});
