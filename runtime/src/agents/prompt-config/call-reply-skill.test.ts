/**
 * `call-reply` is the sandbox's only instruction about the telephone, so where
 * it is loaded IS the feature: a sandbox run and nowhere else. A jailed agent
 * has no `skills_search` and no `tools_load`, so an unloaded skill is one it
 * can never reach; a skill loaded for another role would be prompt weight for
 * an agent whose surface does not carry `call_say`.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ROLE_FORCE_DEFAULTS } from "./config.js";

const SKILL = fileURLToPath(new URL("../../../assets/skills-agent/sandbox/call-reply/SKILL.md", import.meta.url));

describe("the call-reply skill", () => {
  it("is force-loaded for sandbox runs", () => {
    expect(ROLE_FORCE_DEFAULTS.sandbox).toContain("call-reply");
  });

  it("is force-loaded for no other role", () => {
    for (const [role, skills] of Object.entries(ROLE_FORCE_DEFAULTS)) {
      if (role === "sandbox") {
        continue;
      }
      expect(skills, `${role} must not force-load call-reply`).not.toContain("call-reply");
    }
  });

  it("goes last, so no earlier position in the force-loaded prefix moves", () => {
    // The rendered force-load block is a prompt-prefix cache key; appending
    // keeps every session of every existing sandboxed agent on its prefix.
    const sandbox = ROLE_FORCE_DEFAULTS.sandbox;
    expect(sandbox.at(-1)).toBe("call-reply");
    expect(sandbox.slice(0, -1)).toEqual([
      "sandbox-agent-core",
      "sandbox-remember",
      "nano-silent-reply",
      "nano-guard",
      "nano-hosting",
      "nano-todo",
    ]);
  });

  it("ships under the sandbox role tree, named the way the force-load list names it", () => {
    expect(existsSync(SKILL)).toBe(true);
    const source = readFileSync(SKILL, "utf8");
    expect(source).toMatch(/^---\nname: call-reply\n/);
    // Its whole subject is the one tool. Lines, providers and setup are the
    // owner's, and naming them here would teach a public-facing agent about
    // machinery it cannot touch.
    for (const leak of ["phone_line", "vapi", "Vapi", "webhook", "line_", "provider"]) {
      expect(source, `call-reply must not mention ${leak}`).not.toContain(leak);
    }
    expect(source).toContain("call_say");
  });
});
