import { describe, expect, it } from "vitest";
import { DEFAULT_CLI_NAME, replaceCliName, resolveCliName } from "./cli-name.js";

/**
 * Plan step 1.3, the CLI's own name.
 *
 * Every example the CLI prints -- root help, per-command help, the "run this to
 * fix it" lines in doctor and the config guard -- is stored spelled `openclaw`
 * and rewritten at render time through this module. So this is the one file
 * that decides what the product calls itself in its own output, and the default
 * is the answer for every invocation whose `argv[1]` is not one of the two bin
 * names: `node easy.mjs`, a dist entry, a test runner, a daemon unit.
 *
 * Both spellings stay RECOGNISED, though, and that is the point of the pair: a
 * user who typed `openclaw` gets examples they can paste back, not examples for
 * a command they did not run.
 */

describe("resolveCliName", () => {
  it("answers `easy` by default", () => {
    expect(DEFAULT_CLI_NAME).toBe("easy");
    expect(resolveCliName([])).toBe("easy");
    expect(resolveCliName(["node"])).toBe("easy");
  });

  it("echoes back whichever bin name was invoked", () => {
    expect(resolveCliName(["node", "/usr/local/bin/easy", "status"])).toBe("easy");
    expect(resolveCliName(["node", "/usr/local/bin/openclaw", "status"])).toBe("openclaw");
    expect(resolveCliName(["node", "/repo/node_modules/.bin/openclaw"])).toBe("openclaw");
  });

  it("falls back to `easy` for a launcher file or any other entry", () => {
    // The launchers are not bin names: `node easy.mjs` and `node openclaw.mjs`
    // are the container CMD and the host units, and both are our own product
    // speaking, so both say `easy`.
    expect(resolveCliName(["node", "/app/easy.mjs", "gateway"])).toBe("easy");
    expect(resolveCliName(["node", "/app/openclaw.mjs", "gateway"])).toBe("easy");
    expect(resolveCliName(["node", "/app/dist/entry.js", "gateway"])).toBe("easy");
    expect(resolveCliName(["node", "/repo/node_modules/.bin/vitest"])).toBe("easy");
  });

  it("trims the entry before matching", () => {
    expect(resolveCliName(["node", "  openclaw  "])).toBe("openclaw");
  });
});

describe("replaceCliName", () => {
  it("rewrites a stored example into the name the user invoked", () => {
    expect(replaceCliName("openclaw doctor --fix", "easy")).toBe("easy doctor --fix");
    expect(replaceCliName("easy doctor --fix", "openclaw")).toBe("openclaw doctor --fix");
  });

  it("rewrites both spellings behind a package runner", () => {
    expect(replaceCliName("pnpm openclaw doctor", "easy")).toBe("pnpm easy doctor");
    expect(replaceCliName("npx easy status", "openclaw")).toBe("npx openclaw status");
    expect(replaceCliName("bunx openclaw status", "easy")).toBe("bunx easy status");
  });

  it("leaves a bare command name alone", () => {
    expect(replaceCliName("openclaw", "easy")).toBe("easy");
    expect(replaceCliName("easy", "easy")).toBe("easy");
  });

  it("does not touch a command that is not ours, or a longer word that starts the same", () => {
    expect(replaceCliName("git status", "easy")).toBe("git status");
    expect(replaceCliName("openclawesque --help", "easy")).toBe("openclawesque --help");
    expect(replaceCliName("easyclaw --help", "openclaw")).toBe("easyclaw --help");
    expect(replaceCliName("   ", "easy")).toBe("   ");
  });

  it("rewrites only the leading token", () => {
    // `--message "ask openclaw"` is content, not a command name.
    expect(replaceCliName('openclaw message send --message "ask openclaw"', "easy")).toBe(
      'easy message send --message "ask openclaw"',
    );
  });
});
