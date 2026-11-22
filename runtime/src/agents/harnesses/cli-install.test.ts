// harness_setup installs a harness's CLI on demand, into the persistent tools area, and only where the harness's own
// sessions run it (Frank, 22 Nov 2026: harnesses are "managed by agents not really embedded in our image").

import { describe, expect, it, vi } from "vitest";
import { HARNESS_IDS, HARNESSES } from "../../canon/harnesses/index.js";
import { ensureHarnessCli, type HarnessCliDeps, harnessSessionsRunCli } from "./cli-install.js";

function deps(
  overrides: Partial<HarnessCliDeps> & { found?: Array<string | null> } = {},
): HarnessCliDeps & { calls: string[][] } {
  const found = [...(overrides.found ?? [])];
  const calls: string[][] = [];
  return {
    calls,
    find: overrides.find ?? (() => found.shift() ?? null),
    npm:
      overrides.npm ??
      (async (args) => {
        calls.push(args);
        return { code: 0, output: "added 1 package", timedOut: false };
      }),
    prefix: overrides.prefix ?? (() => "/state/tools/npm"),
    prefixFromEnv: overrides.prefixFromEnv ?? (() => true),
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

describe("ensureHarnessCli", () => {
  it("installs nothing for a harness whose adapter brings its own copy", async () => {
    const d = deps();
    expect(await ensureHarnessCli(HARNESSES.claude, d)).toEqual({ needed: false, path: null });
    expect(d.calls).toEqual([]);
  });

  it("leaves a CLI that is already there alone", async () => {
    const d = deps({ found: ["/usr/local/bin/kimi"] });
    expect(await ensureHarnessCli(HARNESSES.kimi, d)).toEqual({
      needed: true,
      path: "/usr/local/bin/kimi",
      installed: "already",
    });
    expect(d.calls).toEqual([]);
  });

  it("installs the definition's own package when missing, into the prefix the environment names", async () => {
    const d = deps({ found: [null, "/state/tools/npm/bin/kimi"] });
    const state = await ensureHarnessCli(HARNESSES.kimi, d);
    expect(state).toEqual({ needed: true, path: "/state/tools/npm/bin/kimi", installed: "now" });
    expect(d.calls).toEqual([["install", "-g", HARNESSES.kimi.install.npmPackage]]);
  });

  it("names the persistent prefix itself when the environment names none", async () => {
    const d = deps({ found: [null, "/state/tools/npm/bin/kimi"], prefixFromEnv: () => false });
    await ensureHarnessCli(HARNESSES.kimi, d);
    expect(d.calls).toEqual([["install", "-g", HARNESSES.kimi.install.npmPackage, "--prefix", "/state/tools/npm"]]);
  });

  it("says why when npm fails, with the end of its output and never more", async () => {
    const output = `${"noise\n".repeat(200)}npm ERR! code E404\nnpm ERR! 404 Not Found`;
    const d = deps({ npm: vi.fn(async () => ({ code: 1, output, timedOut: false })) });
    const state = await ensureHarnessCli(HARNESSES.kimi, d);
    expect(state).toMatchObject({ needed: true, path: null });
    const error = "error" in state ? state.error : "";
    expect(error).toContain("E404");
    expect(error.length).toBeLessThan(600);
  });

  it("says so when npm runs out of time", async () => {
    const d = deps({ npm: async () => ({ code: null, output: "", timedOut: true }) });
    const state = await ensureHarnessCli(HARNESSES.kimi, d);
    expect("error" in state ? state.error : "").toMatch(/did not finish/);
  });

  it("does not take an install npm reports as done for one, when no binary appears", async () => {
    const state = await ensureHarnessCli(HARNESSES.kimi, deps());
    expect("error" in state ? state.error : "").toMatch(/no kimi binary/);
  });
});
