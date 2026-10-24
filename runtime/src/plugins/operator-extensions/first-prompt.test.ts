import { describe, expect, it } from "vitest";
import { hasOperatorPrompt, OPERATOR_FIRST_PROMPT_FRAME, prependOperatorPrompt } from "./first-prompt.js";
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

describe("operator text on a session's first prompt", () => {
  it("leaves the prompt as it is when no package carries prompt text", () => {
    const prompt = "Fix the failing test.";
    expect(prependOperatorPrompt(prompt, [])).toBe(prompt);
    expect(prependOperatorPrompt(prompt, [pkg("skills-only", null)])).toBe(prompt);
    expect(hasOperatorPrompt([])).toBe(false);
    expect(hasOperatorPrompt([pkg("skills-only", null)])).toBe(false);
  });

  it("leads with the frame, then each package's text in id order, then a divider and the task", () => {
    const packages = [pkg("alpha", "No torrents."), pkg("beta", "No card data.")];
    expect(hasOperatorPrompt(packages)).toBe(true);
    expect(prependOperatorPrompt("Fix the failing test.", packages)).toBe(
      [
        OPERATOR_FIRST_PROMPT_FRAME,
        "## alpha/prompt.md\n\nNo torrents.",
        "---",
        "## beta/prompt.md\n\nNo card data.",
        "---",
        "Fix the failing test.",
      ].join("\n\n"),
    );
  });

  it("names no host path, and renders byte-identically on every call", () => {
    const packages = [pkg("acme-cloud", "No torrents.")];
    const first = prependOperatorPrompt("a", packages);
    expect(first).not.toContain("/etc/1p/extensions");
    expect(prependOperatorPrompt("a", packages)).toBe(first);
    // The prefix before the task is the same whatever the task is, so it can be cached.
    expect(prependOperatorPrompt("b", packages).slice(0, -1)).toBe(first.slice(0, -1));
  });
});
