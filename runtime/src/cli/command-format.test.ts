import { describe, expect, it } from "vitest";
import { formatCliCommand } from "./command-format.js";

/**
 * Plan step 1.3: the profile flag survives the CLI's rename.
 *
 * `formatCliCommand` does two things in order -- rewrite the stored `openclaw`
 * example into the name the user invoked, then splice `--profile <name>` in
 * after that name when a profile is active. The second half matches the command
 * name with a regex of its own, so the moment the first half started emitting
 * `easy` the splice stopped firing and every profile user was handed a command
 * that would run against the WRONG profile. Silent, plausible, and only a pin
 * that spells the profile case out catches it.
 *
 * Under vitest `argv[1]` is the runner, so `resolveCliName()` returns the
 * default -- which is exactly the invocation these examples are rendered for on
 * a host (`easy`, a dist entry, a systemd unit).
 */

describe("formatCliCommand", () => {
  it("renders stored examples under the product's own name", () => {
    expect(formatCliCommand("1p doctor --fix", {})).toBe("1p doctor --fix");
    expect(formatCliCommand("pnpm 1p doctor", {})).toBe("pnpm 1p doctor");
  });

  it("splices the active profile in after the command name", () => {
    expect(formatCliCommand("1p doctor --fix", { PLAYER_ONE_PROFILE: "work" })).toBe(
      "1p --profile work doctor --fix",
    );
  });

  it("splices it in for an example already written in the Player One spelling", () => {
    expect(formatCliCommand("1p doctor --fix", { PLAYER_ONE_PROFILE: "work" })).toBe("1p --profile work doctor --fix");
  });

  it("splices it in behind a package runner", () => {
    expect(formatCliCommand("pnpm 1p doctor", { PLAYER_ONE_PROFILE: "work" })).toBe("pnpm 1p --profile work doctor");
  });

  it("splices it in for a bare command", () => {
    expect(formatCliCommand("openclaw", { PLAYER_ONE_PROFILE: "test" })).toBe("1p --profile test");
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
