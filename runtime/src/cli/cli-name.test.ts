import { describe, expect, it } from "vitest";
import { DEFAULT_CLI_NAME, replaceCliName, resolveCliName } from "./cli-name.js";

/**
 * The CLI's own name.
 *
 * Every example the CLI prints -- root help, per-command help, the "run this to
 * fix it" lines in doctor and the config guard -- is rewritten at render time
 * through this module, so this is the one file that decides what the product
 * calls itself in its own output: `1p`, whatever `argv[1]` was.
 */

describe("resolveCliName", () => {
  it("answers `1p`", () => {
    expect(DEFAULT_CLI_NAME).toBe("1p");
    expect(resolveCliName()).toBe("1p");
  });
});

describe("replaceCliName", () => {
  it("rewrites a stored example's leading command", () => {
    expect(replaceCliName("1p doctor --fix", "1p")).toBe("1p doctor --fix");
    expect(replaceCliName("1p doctor --fix", "1p-dev")).toBe("1p-dev doctor --fix");
  });

  it("rewrites the command behind a package runner", () => {
    expect(replaceCliName("pnpm 1p doctor", "1p-dev")).toBe("pnpm 1p-dev doctor");
    expect(replaceCliName("npx 1p status", "1p-dev")).toBe("npx 1p-dev status");
    expect(replaceCliName("bunx 1p status", "1p-dev")).toBe("bunx 1p-dev status");
  });

  it("rewrites a bare command name", () => {
    expect(replaceCliName("1p", "1p-dev")).toBe("1p-dev");
  });

  it("does not touch a command that is not ours, or a longer word that starts the same", () => {
    expect(replaceCliName("git status", "1p-dev")).toBe("git status");
    expect(replaceCliName("1password --help", "1p-dev")).toBe("1password --help");
    expect(replaceCliName("   ", "1p-dev")).toBe("   ");
  });

  it("rewrites only the leading token", () => {
    // `--message "ask 1p"` is content, not a command name.
    expect(replaceCliName('1p message send --message "ask 1p"', "1p-dev")).toBe(
      '1p-dev message send --message "ask 1p"',
    );
  });
});
