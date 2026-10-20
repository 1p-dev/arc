import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const sandboxScript = path.join(repoRoot, "runtime", "scripts", "sandbox-agent.sh");

/**
 * `sandbox-agent share create` applies the share's ACLs to its whole tree as
 * root, and a share's rw members can create links in it. setfacl's default
 * walk already skips links below its argument, but it walks by path; `-P`
 * makes the walk physical so it never follows one (A5 review, round 4, N2).
 * The flag is the rule, so the flag is what this pins: a behavioural test with
 * a planted link passes with or without it.
 */
describe("sandbox-agent's recursive ACL walks", () => {
  it("never follow a link: every recursive setfacl walks physically (-P)", () => {
    const recursive = fs
      .readFileSync(sandboxScript, "utf8")
      .split("\n")
      .filter((line) => /\bsetfacl\b/.test(line) && /\s-R\b/.test(line));

    expect(recursive.length).toBeGreaterThan(0);
    for (const line of recursive) {
      expect(line).toMatch(/\s-P\b/);
    }
  });
});
