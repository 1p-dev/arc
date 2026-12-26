import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const testPaths = vi.hoisted(() => ({ customSkillsDir: "" }));

// Same catalog seam as skills-load-notes-limit: 1261f72dd deleted the legacy
// workspace scan, so a fixture on disk is invisible unless the catalog resolves
// it, and save_memory uses the same resolver as a skill-name typo guard.
// Mocked at the catalog module itself, not at the `player-one/plugin-sdk/skill-catalog`
// seam: the resolver moved into the runtime and imports `catalog/wiring.js`
// directly, so a mock on the seam specifier is an inert double that lets every
// case fail as "No skill matched". Mocking wiring.js covers both the direct
// import and anything still reaching it through the seam. `importOriginal` is
// spread so nothing the module provides is dropped.
vi.mock("../../runtime/src/agents/skills/catalog/wiring.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureSkillCatalog: async () => undefined,
  catalogResolve: async () => null,
  catalogWorkspaceSkillFileByDir: async (workspaceDir: string, skillName: string) => {
    const candidate = join(workspaceDir, "skills", skillName, "SKILL.md");
    return existsSync(candidate) ? candidate : null;
  },
}));

// Mocked at the CANON, not at the `player-one-paths` seam. The seam's
// `getCustomSkillsDir()` is a call-through to `resolvePlayerOneCustomSkillsDir`, so
// overriding the canon covers the plugin modules that still go through the seam
// AND the runtime resolver, which now imports the canon directly. Overriding
// only the seam would leave the resolver reading the real custom-skills dir.
vi.mock("../../runtime/src/canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolvePlayerOneCustomSkillsDir: () => testPaths.customSkillsDir,
}));

import { createSaveMemoryTool } from "../../runtime/src/agents/memory/save-memory.js";

const LIMIT_BYTES = 4_096;

let directory: string;
let workspace: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "save-memory-notes-limit-"));
  workspace = join(directory, "workspace");
  testPaths.customSkillsDir = join(directory, "custom-skills");
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

function makeSkill(skillName: string): {
  notesPath: string;
  tool: ReturnType<typeof createSaveMemoryTool>;
} {
  const skillDirectory = join(workspace, "skills", skillName);
  mkdirSync(skillDirectory, { recursive: true });
  writeFileSync(
    join(skillDirectory, "SKILL.md"),
    `---\nname: ${skillName}\ndescription: Exercise the skill-notes size guard.\n---\n\n# ${skillName}\n`,
    "utf8",
  );
  return {
    notesPath: join(skillDirectory, "NOTES.md"),
    tool: createSaveMemoryTool(workspace),
  };
}

describe("save_memory skill-notes size guard", () => {
  it("refuses to add a lesson to notes that are not UTF-8, and leaves them as they were", async () => {
    const skillName = "latin-notes";
    const { notesPath, tool } = makeSkill(skillName);
    const bytes = Buffer.from("- caf\u00e9\n", "latin1");
    writeFileSync(notesPath, bytes);

    const result = await tool.execute("latin", { skill: skillName, scope: "agent", lesson: "Something new." });

    expect(result).toMatchObject({
      status: "error",
      error: "file_not_utf8",
      message: expect.stringContaining("convert it to UTF-8 first"),
    });
    expect(readFileSync(notesPath).equals(bytes)).toBe(true);
  });

  it("allows exactly 4,096 persisted UTF-8 bytes", async () => {
    const skillName = "exact-notes-limit";
    const { notesPath, tool } = makeSkill(skillName);
    const notes = `${"🙂".repeat(1_023)}abc`;

    expect(Buffer.byteLength(notes, "utf8")).toBe(LIMIT_BYTES - 1);
    const result = await tool.execute("exact", {
      skill: skillName,
      scope: "agent",
      notes,
    });

    expect(result).toMatchObject({
      saved: true,
      target: "skill_notes_edit",
      skill: skillName,
      scope: "agent",
      cleared: false,
    });
    expect(Buffer.byteLength(readFileSync(notesPath, "utf8"), "utf8")).toBe(LIMIT_BYTES);
  });

  it("rejects a distinct append over the limit and explains the unchanged result", async () => {
    const skillName = "append-over-notes-limit";
    const { notesPath, tool } = makeSkill(skillName);
    const notes = "x".repeat(LIMIT_BYTES - 1);
    await tool.execute("seed", { skill: skillName, scope: "agent", notes });
    const before = readFileSync(notesPath, "utf8");

    const result = await tool.execute("append", {
      skill: skillName,
      scope: "agent",
      lesson: "Keep retry budgets separate from provider rotation budgets.",
    });

    expect(result).toMatchObject({
      status: "error",
      error: "skill_notes_limit_exceeded",
      skill: skillName,
      scope: "agent",
      current_bytes: LIMIT_BYTES,
      proposed_bytes: expect.any(Number),
      limit_bytes: LIMIT_BYTES,
      current_notes: { agent: before },
      message: expect.stringMatching(/not saved.*unchanged/i),
    });
    expect((result as { proposed_bytes: number }).proposed_bytes).toBeGreaterThan(LIMIT_BYTES);
    expect((result as { message: string }).message).toMatch(/distil|consolidate/i);
    expect(readFileSync(notesPath, "utf8")).toBe(before);
  });

  it("rejects an oversized UTF-8 bulk replacement without changing the file", async () => {
    const skillName = "utf8-notes-limit";
    const { notesPath, tool } = makeSkill(skillName);
    await tool.execute("seed", {
      skill: skillName,
      scope: "agent",
      notes: "- Keep this note.",
    });
    const before = readFileSync(notesPath, "utf8");
    const oversized = "🙂".repeat(1_024);

    expect(oversized.length).toBeLessThan(LIMIT_BYTES);
    const result = await tool.execute("replace", {
      skill: skillName,
      scope: "agent",
      notes: oversized,
    });

    expect(result).toMatchObject({
      status: "error",
      error: "skill_notes_limit_exceeded",
      current_bytes: Buffer.byteLength(before, "utf8"),
      proposed_bytes: LIMIT_BYTES + 1,
      limit_bytes: LIMIT_BYTES,
      current_notes: { agent: before },
      message: expect.stringMatching(/utf-8 bytes/i),
    });
    expect(readFileSync(notesPath, "utf8")).toBe(before);
  });

  it("keeps a duplicate on a full file as a duplicate no-op", async () => {
    const skillName = "duplicate-full-notes";
    const { notesPath, tool } = makeSkill(skillName);
    const lesson = "Use the stable duplicate marker before saving skill guidance.";
    const prefix = `- May 1st 2026 [note] ${lesson}\n`;
    const notes = `${prefix}${"z".repeat(LIMIT_BYTES - 1 - Buffer.byteLength(prefix, "utf8"))}`;
    await tool.execute("seed", { skill: skillName, scope: "agent", notes });
    const before = readFileSync(notesPath, "utf8");

    const result = await tool.execute("duplicate", {
      skill: skillName,
      scope: "agent",
      lesson,
    });

    expect(result).toMatchObject({
      saved: false,
      target: "skill_notes",
      skill: skillName,
      scope: "agent",
      current_notes: { agent: before },
      message: expect.stringMatching(/near-identical lesson/i),
    });
    expect(result).not.toMatchObject({ error: "skill_notes_limit_exceeded" });
    expect(readFileSync(notesPath, "utf8")).toBe(before);
  });

  it("allows a legacy oversized file to shrink and then be cleared", async () => {
    const skillName = "legacy-oversized-notes";
    const { notesPath, tool } = makeSkill(skillName);
    const legacy = `${"l".repeat(5_000)}\n`;
    writeFileSync(notesPath, legacy, "utf8");

    const smallerButStillOversized = "s".repeat(4_499);
    const shrunk = await tool.execute("shrink", {
      skill: skillName,
      scope: "agent",
      notes: smallerButStillOversized,
    });

    expect(shrunk).toMatchObject({
      saved: true,
      target: "skill_notes_edit",
      skill: skillName,
      scope: "agent",
      cleared: false,
    });
    expect(readFileSync(notesPath).byteLength).toBe(4_500);

    const cleared = await tool.execute("clear", {
      skill: skillName,
      scope: "agent",
      notes: "",
    });
    expect(cleared).toMatchObject({
      saved: true,
      target: "skill_notes_edit",
      skill: skillName,
      scope: "agent",
      cleared: true,
    });
    expect(existsSync(notesPath)).toBe(false);
  });
});
