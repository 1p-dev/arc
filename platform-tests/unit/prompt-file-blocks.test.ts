import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { buildBootstrapBlock } from "../../runtime/src/agents/prompt/bootstrap-section.js";
import {
  endsWithPromptFileRun,
  joinPromptSections,
  PROMPT_FILE_SEPARATOR,
  promptFileRun,
  startsWithPromptFileRun,
} from "../../runtime/src/agents/prompt/file-blocks.js";
import { buildForceLoadedSection } from "../../runtime/src/agents/prompt/skills-sections.js";
import { getDefaultConfig } from "../../runtime/src/agents/prompt-config/config.js";

/**
 * Every whole file the base prompt carries must say which file it is and where
 * it stops. Two assemblers put files in: the force-loaded skills block (the
 * nano-* kit, the sandbox kernel) and the bootstrap block (workspace files).
 * Before 2026-09-15 only the second named its files, and neither put a rule
 * between them, so nano skills ran together in the prompt and the boundary
 * depended on every skill body opening with its own H1.
 *
 * Assertions are names and counts, never a whole-prompt snapshot: what matters
 * is that each file is named once and that the number of rules is one less than
 * the number of files, whatever the bodies say.
 */

/** Rules on their own line -- the separator, not a body's own horizontal rule. */
function countSeparators(text: string): number {
  return text.split("\n").filter((line) => line === PROMPT_FILE_SEPARATOR).length;
}

function skill(name: string, body: string) {
  return {
    name,
    content: `---\nname: ${name}\ndescription: ${name} rules\n---\n${body}`,
    path: nodePath.join(nodePath.parse(process.cwd()).root, "state", "skills", name, "SKILL.md"),
  };
}

describe("force-loaded skills block: one named file per skill", () => {
  const nano = [
    skill("nano-loop", "# Your loop\n\nSearch, work, save."),
    skill("nano-saving-memory", "# Saving memory\n\nSave through save_memory."),
    // No H1 of its own: the shape that used to bleed into its neighbour.
    skill("nano-narration", "Narrate one sentence before a tool call."),
    skill("nano-todo", "# Todo\n\nKeep a TODO list for multi-step work."),
  ];

  it("names every skill file as a header and separates each from the next", () => {
    const rendered = buildForceLoadedSection(nano);

    for (const entry of nano) {
      expect(rendered).toContain(`## ${entry.name}/SKILL.md`);
      // Named once, not once per mention.
      expect(rendered.split(`## ${entry.name}/SKILL.md`).length - 1).toBe(1);
    }
    expect(countSeparators(rendered)).toBe(nano.length - 1);
  });

  it("leaves the bodies alone and drops only the frontmatter", () => {
    const rendered = buildForceLoadedSection(nano);

    expect(rendered).toContain("Narrate one sentence before a tool call.");
    expect(rendered).toContain("Search, work, save.");
    expect(rendered).not.toContain("description: nano-loop rules");
    // The header sits above the body, and the body still owns its own H1.
    expect(rendered.indexOf("## nano-loop/SKILL.md")).toBeLessThan(rendered.indexOf("# Your loop"));
  });

  it("renders a single force-load with a header and no dangling rule", () => {
    const rendered = buildForceLoadedSection([
      skill("sandbox-agent-core", "# Kernel\n\nYou are jailed."),
    ]);

    expect(rendered).toContain("## sandbox-agent-core/SKILL.md");
    expect(countSeparators(rendered)).toBe(0);
  });

  it("renders nothing when nothing is force-loaded", () => {
    expect(buildForceLoadedSection([])).toBe("");
  });
});

describe("bootstrap block: one named file per workspace file", () => {
  let workspaceDir = "";

  beforeEach(() => {
    workspaceDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "player-one-prompt-files-"));
  });

  afterEach(() => {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  function write(name: string, body: string): void {
    fs.writeFileSync(nodePath.join(workspaceDir, name), body, "utf-8");
  }

  it("names every enabled file as a header and separates each from the next", async () => {
    const files = ["BOOTSTRAP.md", "AGENTS.md", "ROLE.md", "MEMORY.md"];
    write("BOOTSTRAP.md", "# BOOTSTRAP\n\nYou are a new agent.");
    write("AGENTS.md", "Operator rule: answer in British English.");
    write("ROLE.md", "You are Iris's assistant.");
    write("MEMORY.md", "Iris prefers short replies.");
    // Never rendered: what an agent knows about the operator is on their card.
    write("USER.md", "The user is called Iris.");

    const rendered = await buildBootstrapBlock({
      promptConfig: getDefaultConfig("worker"),
      workspaceDir,
      // Sandbox and engram agents skip the instruction hierarchy, so AGENTS.md
      // is rendered here and the block carries all four files.
      rendersHierarchy: false,
    });

    for (const name of files) {
      expect(rendered).toContain(`## ${name}`);
      expect(rendered.split(`## ${name}`).length - 1).toBe(1);
    }
    expect(rendered).not.toContain("## USER.md");
    // Nobody asked for the setup skill, so BOOTSTRAP.md stands alone.
    expect(rendered).not.toContain("first-run-setup/SKILL.md");
    expect(countSeparators(rendered)).toBe(files.length - 1);
  });

  it("counts rules against the files actually rendered, not the files on disk", async () => {
    write("BOOTSTRAP.md", "# BOOTSTRAP\n\nYou are a new agent.");
    write("AGENTS.md", "Operator rule: answer in British English.");
    // Only a comment and its own title: no content, so no block and no rule.
    write("ROLE.md", "# ROLE\n\n<!-- fill this in -->");
    // Force-disabled whatever the config says.
    write("SOUL.md", "I am the soul of the machine.");

    const rendered = await buildBootstrapBlock({
      promptConfig: getDefaultConfig("worker"),
      workspaceDir,
      rendersHierarchy: true, // AGENTS.md belongs to the instruction hierarchy
      includeFirstRunSetup: true,
    });

    expect(rendered).toContain("## BOOTSTRAP.md");
    expect(rendered).not.toContain("## AGENTS.md");
    expect(rendered).not.toContain("## ROLE.md");
    expect(rendered).not.toContain("## SOUL.md");
    // The setup skill beside BOOTSTRAP.md is a file of its own.
    expect(rendered).toContain("## first-run-setup/SKILL.md");
    expect(countSeparators(rendered)).toBe(1);
  });

  it("uses the same header and rule shape as the force-loaded block", async () => {
    write("BOOTSTRAP.md", "# BOOTSTRAP\n\nYou are a new agent.");
    write("ROLE.md", "You are Iris's assistant.");

    const bootstrap = await buildBootstrapBlock({
      promptConfig: getDefaultConfig("worker"),
      workspaceDir,
      rendersHierarchy: true,
    });
    const forceLoaded = buildForceLoadedSection([
      skill("nano-loop", "# Your loop\n\nSearch, work, save."),
      skill("nano-todo", "# Todo\n\nKeep a TODO list."),
    ]);

    const boundary = `\n\n${PROMPT_FILE_SEPARATOR}\n\n## `;
    expect(bootstrap).toContain(boundary);
    expect(forceLoaded).toContain(boundary);
  });
});

/**
 * The sections of the system prompt are joined by one function so a file
 * boundary is ruled wherever two runs of files meet, even when every prose
 * section between them is empty on the host (mai's second read of 0.3.238
 * found three such joins: the last shared skill to the first role skill, the
 * last role skill to ALL-AGENTS.md, and USER.md to the primary memory READ.md).
 */
describe("joinPromptSections", () => {
  const RULE = `\n\n${PROMPT_FILE_SEPARATOR}\n\n`;
  const files = (label: string) => promptFileRun(`## ${label}\n\nbody of ${label}`);

  it("rules the join between two runs of files, and only there", () => {
    expect(joinPromptSections([files("a/SKILL.md"), files("AGENTS.md")])).toBe(
      `## a/SKILL.md\n\nbody of a/SKILL.md${RULE}## AGENTS.md\n\nbody of AGENTS.md`,
    );
    expect(joinPromptSections([files("a/SKILL.md"), "## Available Tools\n\n| t |", files("AGENTS.md")])).toBe(
      `## a/SKILL.md\n\nbody of a/SKILL.md\n\n## Available Tools\n\n| t |\n\n## AGENTS.md\n\nbody of AGENTS.md`,
    );
    expect(joinPromptSections(["Prepend.", "Append."])).toBe("Prepend.\n\nAppend.");
  });

  it("drops empty sections before deciding who the neighbours are", () => {
    expect(joinPromptSections([files("a/SKILL.md"), "", undefined, null, promptFileRun(""), files("USER.md")])).toBe(
      `## a/SKILL.md\n\nbody of a/SKILL.md${RULE}## USER.md\n\nbody of USER.md`,
    );
    expect(joinPromptSections(["", promptFileRun("")])).toBe("");
  });

  it("names whether a section list opens or closes on a run of files", () => {
    expect(endsWithPromptFileRun(["Directive.", files("nano-x/SKILL.md"), "", promptFileRun("")])).toBe(true);
    expect(endsWithPromptFileRun([files("nano-x/SKILL.md"), "## Component versions"])).toBe(false);
    expect(endsWithPromptFileRun([])).toBe(false);
    expect(startsWithPromptFileRun(["", files("nano-main-identity/SKILL.md"), "Prepend."])).toBe(true);
    expect(startsWithPromptFileRun(["Prepend.", files("nano-main-identity/SKILL.md")])).toBe(false);
  });
});
