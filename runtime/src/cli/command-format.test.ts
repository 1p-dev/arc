import { describe, expect, it } from "vitest";
import { formatCliCommand } from "./command-format.js";

/**
 * `formatCliCommand` does two things in order -- rewrite the stored example
 * into the CLI's own name, then splice `--profile <name>` in after that name
 * when a profile is active. A profile user handed a command without the splice
 * runs it against the WRONG profile, silently.
 */

describe("formatCliCommand", () => {
  it("renders stored examples under the product's own name", () => {
    expect(formatCliCommand("1p doctor --fix", {})).toBe("1p doctor --fix");
    expect(formatCliCommand("pnpm 1p doctor", {})).toBe("pnpm 1p doctor");
  });

  it("splices the active profile in after the command name", () => {
    expect(formatCliCommand("1p doctor --fix", { PLAYER_ONE_PROFILE: "work" })).toBe("1p --profile work doctor --fix");
  });

  it("splices it in behind a package runner", () => {
    expect(formatCliCommand("pnpm 1p doctor", { PLAYER_ONE_PROFILE: "work" })).toBe("pnpm 1p --profile work doctor");
  });

  it("splices it in for a bare command", () => {
    expect(formatCliCommand("1p", { PLAYER_ONE_PROFILE: "test" })).toBe("1p --profile test");
  });

  it.each([
    { name: "no profile", env: {} },
    { name: "the default profile", env: { PLAYER_ONE_PROFILE: "default" } },
    { name: "the default profile in any case", env: { PLAYER_ONE_PROFILE: "Default" } },
    { name: "an invalid profile name", env: { PLAYER_ONE_PROFILE: "bad profile" } },
  ])("adds nothing for $name", ({ env }) => {
    expect(formatCliCommand("1p doctor --fix", env)).toBe("1p doctor --fix");
  });

  it("adds nothing when the example already selects a profile", () => {
    expect(formatCliCommand("1p --profile work doctor", { PLAYER_ONE_PROFILE: "work" })).toBe(
      "1p --profile work doctor",
    );
    expect(formatCliCommand("1p --dev doctor", { PLAYER_ONE_PROFILE: "dev" })).toBe("1p --dev doctor");
  });

  it("leaves a command that is not ours alone, profile or no profile", () => {
    expect(formatCliCommand("git status", { PLAYER_ONE_PROFILE: "work" })).toBe("git status");
  });
});
