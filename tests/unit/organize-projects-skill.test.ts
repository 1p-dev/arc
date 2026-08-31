import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const skill = readFileSync(
  join(__dirname, "../../easyclaw/assets/skills/organize-projects/SKILL.md"),
  "utf-8",
);

describe("organize-projects skill", () => {
  it("audits every Project and covers the complete organisation surface", () => {
    expect(skill).toContain("inspect every Project returned by `project_list`");
    expect(skill).toContain("default Workspace");
    expect(skill).toContain("`workspace_get` and `memory_system_get`");
    expect(skill).toContain("Shared Memory Spaces and standalone Workspaces");
    expect(skill).toContain("Automation moves for Jobs, Flows and Scheduled Tasks");
    expect(skill).toContain("Check Fold-backed context in each preview");
  });

  it("offers conversation discovery and gates all moves on confirmation", () => {
    expect(skill).toContain("Offer to search existing conversations");
    expect(skill).toContain("`project_sessions` with `dry_run: true`");
    expect(skill).toContain("Make no membership, connection, Workspace, chat, Automation or Fold change until the operator confirms");
  });

  it("preserves owner-bound context and verifies resource rights", () => {
    expect(skill).toContain("primary Memory Space and canonical Workspace");
    expect(skill).toContain("`use` for read access or `manage` for write/edit access");
    expect(skill).toContain("preview the affected Agents' effective context");
  });
});
