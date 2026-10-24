import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hasHostRules, HOST_RULES_FRAME, prependHostRules, resetHostRulesForTest } from "./first-prompt.js";
import type { OperatorExtension } from "./load.js";

const pkg = (id: string, prompt: string | null): OperatorExtension => ({
  id,
  version: "1.0.0",
  gatewayRange: ">=1.0.0",
  root: `/etc/1p/extensions/${id}`,
  prompt,
  skillsDir: null,
  skillDataDir: null,
  hasCode: false,
  rangeChecked: true,
});

const GUARD_HEADER = "## nano-guard/SKILL.md\n\n# Guard rules";

describe("the host's rules on a session's first prompt", () => {
  afterEach(() => {
    delete process.env.PLAYER_ONE_BUNDLED_SKILLS_DIR;
    resetHostRulesForTest();
  });

  it("sends the guard alone when no package carries prompt text", () => {
    const sent = prependHostRules("Fix the failing test.", [pkg("skills-only", null)]);
    expect(hasHostRules([])).toBe(true);
    expect(sent.startsWith(`${HOST_RULES_FRAME}\n\n${GUARD_HEADER}`)).toBe(true);
    expect(sent).not.toContain("prompt.md");
    expect(sent.endsWith("\n\n---\n\nFix the failing test.")).toBe(true);
  });

  it("leads with the frame, then the guard, then each package's text in id order, then a divider and the task", () => {
    const packages = [pkg("alpha", "No torrents."), pkg("beta", "No card data.")];
    const sent = prependHostRules("Fix the failing test.", packages);
    expect(sent.startsWith(`${HOST_RULES_FRAME}\n\n${GUARD_HEADER}`)).toBe(true);
    expect(
      sent.endsWith(
        [
          "",
          "## alpha/prompt.md\n\nNo torrents.",
          "---",
          "## beta/prompt.md\n\nNo card data.",
          "---",
          "Fix the failing test.",
        ].join("\n\n"),
      ),
    ).toBe(true);
    expect(sent.indexOf("## nano-guard/SKILL.md")).toBeLessThan(sent.indexOf("## alpha/prompt.md"));
  });

  it("carries the guard's body without its frontmatter", () => {
    const sent = prependHostRules("a", []);
    expect(sent).not.toContain("disable-model-invocation");
    expect(sent).toContain("**Illegal or abusive material:**");
  });

  it("names no host path, and renders byte-identically on every call", () => {
    const packages = [pkg("acme-cloud", "No torrents.")];
    const first = prependHostRules("a", packages);
    expect(first).not.toContain("/etc/1p/extensions");
    expect(first).not.toContain("skill-data");
    expect(prependHostRules("a", packages)).toBe(first);
    // The prefix before the task is the same whatever the task is, so it can be cached.
    expect(prependHostRules("b", packages).slice(0, -1)).toBe(first.slice(0, -1));
  });

  it("sends the operator text alone, or nothing, when the bundled guard is missing", () => {
    process.env.PLAYER_ONE_BUNDLED_SKILLS_DIR = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), "no-guard-")),
      "skills",
    );
    resetHostRulesForTest();
    expect(prependHostRules("a", [])).toBe("a");
    expect(hasHostRules([])).toBe(false);
    expect(prependHostRules("a", [pkg("acme-cloud", "No torrents.")])).toBe(
      [HOST_RULES_FRAME, "## acme-cloud/prompt.md\n\nNo torrents.", "---", "a"].join("\n\n"),
    );
  });
});
