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
    expect(formatCliCommand("openclaw doctor --fix", {})).toBe("easy doctor --fix");
    expect(formatCliCommand("pnpm openclaw doctor", {})).toBe("pnpm easy doctor");
  });

  it("splices the active profile in after the command name", () => {
    expect(formatCliCommand("openclaw doctor --fix", { EASY_PROFILE: "work" })).toBe(
      "easy --profile work doctor --fix",
    );
  });

  it("splices it in for an example already written in the Easy spelling", () => {
    expect(formatCliCommand("easy doctor --fix", { EASY_PROFILE: "work" })).toBe(
      "easy --profile work doctor --fix",
    );
  });

  it("splices it in behind a package runner", () => {
    expect(formatCliCommand("pnpm openclaw doctor", { EASY_PROFILE: "work" })).toBe(
      "pnpm easy --profile work doctor",
    );
  });

  it("splices it in for a bare command", () => {
    expect(formatCliCommand("openclaw", { EASY_PROFILE: "test" })).toBe("easy --profile test");
  });

  it.each([
    { name: "no profile", env: {} },
    { name: "the default profile", env: { EASY_PROFILE: "default" } },
    { name: "the default profile in any case", env: { EASY_PROFILE: "Default" } },
    { name: "an invalid profile name", env: { EASY_PROFILE: "bad profile" } },
  ])("adds nothing for $name", ({ env }) => {
    expect(formatCliCommand("openclaw doctor --fix", env)).toBe("easy doctor --fix");
  });

  it("adds nothing when the example already selects a profile", () => {
    expect(formatCliCommand("openclaw --profile work doctor", { EASY_PROFILE: "work" })).toBe(
      "easy --profile work doctor",
    );
    expect(formatCliCommand("openclaw --dev doctor", { EASY_PROFILE: "dev" })).toBe(
      "easy --dev doctor",
    );
  });

  it("leaves a command that is not ours alone, profile or no profile", () => {
    expect(formatCliCommand("git status", { EASY_PROFILE: "work" })).toBe("git status");
  });
});
