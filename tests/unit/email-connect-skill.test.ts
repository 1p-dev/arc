import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Regression guard for #26: the email-connect skill used to tell the agent to
// call `config.patch` with a `path: "channels.email.accounts.<id>"` argument.
// config.patch has no `path` param and merge-patches `raw` at the config ROOT,
// so the account fields landed at root and the gateway rejected them with
// `<root>: Unrecognized keys: "address", ...`. The skill must instead send the
// fully-nested object under channels.email.accounts.

const skill = readFileSync(
  join(__dirname, "../../easyclaw/assets/skills/email-connect/SKILL.md"),
  "utf-8",
);

describe("email-connect skill config.patch shape (#26)", () => {
  it("never passes a `path` argument to config.patch", () => {
    // The bug pattern: a config.patch call that also carries `path:`.
    const offending = skill
      .split("\n")
      .filter((l) => l.includes("config.patch") && /\bpath:/.test(l));
    expect(offending).toEqual([]);
  });

  it("writes the account nested under channels.email.accounts", () => {
    expect(skill).toMatch(/channels:\s*\{\s*email:\s*\{\s*accounts:/);
  });

  it("does not hardcode an operator's home directory in a load path", () => {
    // The prerequisite used to hardcode /home/operator/.openclaw/extensions/email,
    // which is wrong on every deployment except one bare-metal host.
    expect(skill).not.toMatch(/\/home\/\w+\/\.openclaw\/extensions\/email/);
  });
});
