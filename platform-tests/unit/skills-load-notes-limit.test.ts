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

vi.mock("player-one/plugin-sdk/system-entry", () => ({
  appendSystemEntry: vi.fn(),
}));

// Workspace bodies resolve through the runtime skill catalog, not a disk scan:
// 1261f72dd deleted the legacy findWorkspaceSkill recursive walk, and
// The runtime skill resolver now treats a null from the catalog as a real miss with no
// rescue. Without this the fixtures below are invisible and every case fails as
// "No skill matched". Every value export the resolver calls is listed, so
// nothing this module provides is dropped by the mock; the refresh the load
// tool's workspace rescue (#711) asks for on a miss is answered "unchanged", or
// the spread original would boot a real catalog against this machine's home.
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
  catalogRefreshWorkspaceSource: async () => false,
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

import { createSkillsLoadTool } from "../../runtime/src/agents/skills/tools/load-tool.js";

// `bundledRoots` is the required first argument since chunk 13 moved this
// tool to the runtime: only the plugin can locate its own bundled skill
// content, so the runtime takes it as a dependency. The suites below
// exercise workspace and project skills, so an empty root list is right.
const bundledRoots = () => [] as string[];

const NOTES_LOAD_LIMIT_BYTES = 4_096;

let directory: string;
let workspace: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "skills-load-notes-limit-"));
  workspace = join(directory, "workspace");
  testPaths.customSkillsDir = join(directory, "custom-skills");
  mkdirSync(workspace, { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

function writeWorkspaceSkill(
  name: string,
  options: { notes?: string; body?: string } = {},
): { skillPath: string; notesPath: string } {
  const skillDirectory = join(workspace, "skills", name);
  mkdirSync(skillDirectory, { recursive: true });
  const skillPath = join(skillDirectory, "SKILL.md");
  const notesPath = join(skillDirectory, "NOTES.md");
  writeFileSync(
    skillPath,
    [
      "---",
      `name: ${name}`,
      "description: Skill-notes load-limit fixture.",
      "---",
      "",
      `# ${name}`,
      "",
      options.body ?? "Fixture body.",
      "",
    ].join("\n"),
    "utf8",
  );
  if (options.notes !== undefined) writeFileSync(notesPath, options.notes, "utf8");
  return { skillPath, notesPath };
}

function writeSharedNotes(name: string, notes: string): string {
  const notesDirectory = join(testPaths.customSkillsDir, name);
  mkdirSync(notesDirectory, { recursive: true });
  const notesPath = join(notesDirectory, "NOTES.md");
  writeFileSync(notesPath, notes, "utf8");
  return notesPath;
}

async function load(params: Record<string, unknown>): Promise<string> {
  const result = await createSkillsLoadTool(bundledRoots, workspace).execute("load", params);
  expect(typeof result).toBe("string");
  return result as string;
}

function oversizedNotes(head: string, omittedTail: string): string {
  const headBytes = Buffer.byteLength(head, "utf8");
  if (headBytes > NOTES_LOAD_LIMIT_BYTES) throw new Error("fixture head exceeds notes limit");
  return `${head}${"n".repeat(NOTES_LOAD_LIMIT_BYTES - headBytes)}${omittedTail}`;
}

function fullLoadWarning(params: {
  skill: string;
  scope: "agent" | "shared";
  sourceBytes: number;
  loadedBytes?: number;
}): string {
  const loadedBytes = params.loadedBytes ?? NOTES_LOAD_LIMIT_BYTES;
  return [
    "> ⚠️ Skill notes truncated for this load",
    `[skill=${params.skill}; scope=${params.scope}; sourceBytes=${params.sourceBytes};`,
    `loadedBytes=${loadedBytes}; omittedBytes=${params.sourceBytes - loadedBytes};`,
    `limitBytes=${NOTES_LOAD_LIMIT_BYTES}].`,
  ].join(" ");
}

function previewWarning(params: {
  skill: string;
  scope: "agent" | "shared";
  sourceBytes: number;
}): string {
  return [
    "> ⚠️ Attached skill notes exceed the full-load limit",
    `[skill=${params.skill}; scope=${params.scope}; sourceBytes=${params.sourceBytes};`,
    `limitBytes=${NOTES_LOAD_LIMIT_BYTES}].`,
  ].join(" ");
}

describe("skills_load notes load limit", () => {
  it("keeps an exact 4096-byte source intact without a truncation warning", async () => {
    const skillName = "exact-notes-boundary";
    const notes = "a".repeat(NOTES_LOAD_LIMIT_BYTES);
    writeWorkspaceSkill(skillName, { notes });

    const output = await load({ skill: skillName });

    expect(Buffer.byteLength(notes, "utf8")).toBe(NOTES_LOAD_LIMIT_BYTES);
    expect(output).toContain(notes);
    expect(output).not.toContain("Skill notes truncated for this load");
  });

  it("caps a 4097-byte source and reports byte-accurate warning metadata", async () => {
    const skillName = "over-notes-boundary";
    const notes = `${"b".repeat(NOTES_LOAD_LIMIT_BYTES)}z`;
    const { notesPath } = writeWorkspaceSkill(skillName, { notes });

    const output = await load({ skill: skillName });

    expect(Buffer.byteLength(notes, "utf8")).toBe(NOTES_LOAD_LIMIT_BYTES + 1);
    expect(output).toContain(fullLoadWarning({
      skill: skillName,
      scope: "agent",
      sourceBytes: NOTES_LOAD_LIMIT_BYTES + 1,
    }));
    expect(output).toContain("the stored NOTES.md was not changed");
    expect(readFileSync(notesPath, "utf8")).toBe(notes);
  });

  it("cuts only at a UTF-8 boundary, preserves the full skill, and forbids bulk replacement from an excerpt", async () => {
    const skillName = "utf8-safe-notes";
    const skillTail = "FULL_SKILL_TAIL_MUST_SURVIVE";
    const omittedTail = "🙂OMITTED_NOTES_TAIL";
    const notes = `${"c".repeat(NOTES_LOAD_LIMIT_BYTES - 1)}${omittedTail}`;
    const { skillPath, notesPath } = writeWorkspaceSkill(skillName, {
      body: `The whole skill body must remain available.\n\n${skillTail}`,
      notes,
    });
    const expectedLoadedBytes = NOTES_LOAD_LIMIT_BYTES - 1;

    const output = await load({ skill: skillName });

    expect(output).toContain(fullLoadWarning({
      skill: skillName,
      scope: "agent",
      sourceBytes: Buffer.byteLength(notes, "utf8"),
      loadedBytes: expectedLoadedBytes,
    }));
    expect(output).toContain(skillTail);
    expect(output).not.toContain(omittedTail);
    expect(output).not.toContain("�");
    expect(output).toContain("This excerpt is incomplete");
    expect(output).toContain("the file cannot grow");
    expect(output).toContain("before any bulk replacement");
    expect(output).toContain('notes: "<full distilled text>"');
    expect(output).not.toContain('notes: "<full text to keep>"');
    expect(readFileSync(notesPath, "utf8")).toBe(notes);
    expect(readFileSync(skillPath, "utf8")).toContain(skillTail);
  });

  it("returns oversized-note metadata but no note body in preview mode", async () => {
    const skillName = "preview-notes-limit";
    const bodySentinel = "PRIVATE_NOTE_BODY_MUST_NOT_APPEAR";
    const omittedTail = "PREVIEW_OMITTED_TAIL";
    const notes = oversizedNotes(`${bodySentinel}\n`, omittedTail);
    writeWorkspaceSkill(skillName, { notes });

    const output = await load({ skill: skillName, preview: true });

    expect(output).toContain(previewWarning({
      skill: skillName,
      scope: "agent",
      sourceBytes: Buffer.byteLength(notes, "utf8"),
    }));
    expect(output).toContain("Preview does not include note bodies");
    expect(output).not.toContain(bodySentinel);
    expect(output).not.toContain(omittedTail);
    expect(output).not.toContain("## Skill notes from user's folder");
  });

  it("still delivers later skills when an earlier skill has very large notes", async () => {
    const firstSkill = "large-notes-first";
    const secondSkill = "skill-after-large-notes";
    const firstSkillTail = "FIRST_SKILL_BODY_TAIL";
    const secondSkillTail = "SECOND_SKILL_BODY_TAIL";
    const largeNotes = "l".repeat(100_000);
    writeWorkspaceSkill(firstSkill, {
      body: firstSkillTail,
      notes: largeNotes,
    });
    writeWorkspaceSkill(secondSkill, { body: secondSkillTail });

    const output = await load({ skills: [firstSkill, secondSkill] });

    expect(output).toContain(fullLoadWarning({
      skill: firstSkill,
      scope: "agent",
      sourceBytes: Buffer.byteLength(largeNotes, "utf8"),
    }));
    expect(output).toContain(firstSkillTail);
    expect(output).toContain(secondSkillTail);
    expect(output).toContain(`Loaded 2 skill(s): ${firstSkill}, ${secondSkill}`);
    expect(output).not.toContain("omitted, too large");
  });

  it("caps agent and shared notes independently", async () => {
    const skillName = "independent-note-sources";
    const agentHead = "AGENT_NOTES_HEAD\n";
    const sharedHead = "SHARED_NOTES_HEAD\n";
    const agentTail = "AGENT_OMITTED_TAIL";
    const sharedTail = "SHARED_OMITTED_TAIL";
    const agentNotes = oversizedNotes(agentHead, agentTail);
    const sharedNotes = oversizedNotes(sharedHead, sharedTail);
    writeWorkspaceSkill(skillName, { notes: agentNotes });
    writeSharedNotes(skillName, sharedNotes);

    const output = await load({ skill: skillName });

    expect(output).toContain(fullLoadWarning({
      skill: skillName,
      scope: "agent",
      sourceBytes: Buffer.byteLength(agentNotes, "utf8"),
    }));
    expect(output).toContain(fullLoadWarning({
      skill: skillName,
      scope: "shared",
      sourceBytes: Buffer.byteLength(sharedNotes, "utf8"),
    }));
    expect(output.match(/Skill notes truncated for this load/g)).toHaveLength(2);
    expect(output).toContain(agentHead.trim());
    expect(output).toContain(sharedHead.trim());
    expect(output).not.toContain(agentTail);
    expect(output).not.toContain(sharedTail);
  });
});
