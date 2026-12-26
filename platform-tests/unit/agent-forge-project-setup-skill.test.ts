import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const root = join(__dirname, "../..");
const read = (p: string): string => readFileSync(join(root, p), "utf-8");

// This file used to read `runtime/assets/skills-agent/main/create-agent/SKILL.md` and
// require five guidance strings in it. That contract is retired:
//
//   * 630c17954 SPLIT create-agent into three per-fork skills (agent-create,
//     agent-create-sandboxed, agent-create-worker), so the path it opened
//     stopped existing and the test died on ENOENT -- a plumbing error wearing
//     a different face from the content question underneath, which is why the
//     first triage of it called it a stale path and would have "fixed" it by
//     repointing.
//   * The secrets guidance moved into the nano layer by design. Operator,
//     2026-08-20: "no, that should be in nano skills and it is".
//
// So the forks are NOT asserted to carry the five strings: what each fork owns
// is a content decision that has not been made, and inventing one here would
// be this test making policy rather than guarding it.
//
// What IS guarded, because nothing else guards it: the secrets boundary lives
// in nano-agent-security, and no test asserted its CONTENT -- the existing
// references (prompt-config-role-hints, prompt-builder-stability) only assert
// that the skill is force-LOADED. Retiring this file rather than rewriting it
// would have left the rule with a loading guard and no content guard at all.
describe("agent creation guidance", () => {
  it("keeps the secrets boundary in the nano layer, not in prose that can drift", () => {
    const nano = read("runtime/assets/skill-data/nano-agent-security/SKILL.md");

    // The invariants an agent must not lose. Phrased as the skill phrases them.
    expect(nano).toContain("Vault refs are handles, not values");
    expect(nano).toContain("only its child gets the material");
    expect(nano).toContain("Nothing resolves a ref in the `exec` `env` parameter");
    expect(nano).toContain("exec.vaultImport");
  });

  it("still makes the Project explicit in the bundled forge flow", () => {
    const forge = read("runtime/assets/skills-agent/main/forge/SKILL.md");

    expect(forge).toContain("`project_current({})`");
    // agent_forge uses the chat's Project and takes no Project parameter.
    expect(forge).not.toContain("project_id");
    expect(forge).toContain("Project");
    expect(forge).toContain("project_membership");
  });

  it("still asks about shared context and credentials in the bundled setup", () => {
    const forge = read("runtime/assets/skills-agent/main/forge/SKILL.md");

    expect(forge).toContain("shared Workspaces");
    expect(forge).toContain("Memory Spaces");
    expect(forge).toMatch(/credentials|saved accounts/);
    expect(forge).toContain("never ask for secret values in chat");
  });
});
