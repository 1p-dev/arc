import fs from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { createProjectSkill, resolveProjectContentRoot } from "../projects/skills-store.js";
import { createProject, deleteProject, getProject, updateProject } from "../projects/store.js";
import {
  ALL_AGENTS_FILENAME,
  HARNESS_AGENTS_FILENAME,
  INSTRUCTION_FILE_MAX_BYTES,
  PROJECT_AGENTS_FILENAME,
  hasMeaningfulInstructionContent,
  readInstructionFileHeldByPath,
  readInstructionFile,
  resolveAllAgentsFilePath,
  resolveHarnessAgentsFilePath,
  resolveProjectAgentsFilePath,
  writeInstructionFile,
} from "./store.js";

let fixtureRoot = "";
let stateDir = "";
let previousStateDir: string | undefined;

beforeEach(async () => {
  fixtureRoot = await mkdtemp(path.join(os.tmpdir(), "instruction-store-"));
  stateDir = path.join(fixtureRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setPlayerOneDbPathForTests(path.join(fixtureRoot, "1p.db"));
});

afterEach(async () => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  await rm(fixtureRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 10 });
});

describe("instruction file paths", () => {
  it("resolves ALL-AGENTS.md against the overridden state dir", () => {
    expect(resolveAllAgentsFilePath()).toBe(path.join(fs.realpathSync(stateDir), ALL_AGENTS_FILENAME));
  });

  it("keys the project file on the immutable id and survives a rename", () => {
    const project = createProject({ name: "Alpha" });
    const before = resolveProjectAgentsFilePath(project.id);
    expect(before).toBe(path.join(fs.realpathSync(stateDir), "projects", project.id, PROJECT_AGENTS_FILENAME));

    updateProject(project.id, { name: "Renamed after the fact" });
    expect(resolveProjectAgentsFilePath(project.id)).toBe(before);
  });

  it("rejects unregistered and structurally invalid project ids", () => {
    expect(() => resolveProjectAgentsFilePath("not-a-real-project")).toThrow("project_not_found");
    expect(() => resolveProjectAgentsFilePath("../escape")).toThrow("invalid_project_id");
    expect(() => resolveProjectAgentsFilePath("")).toThrow("invalid_project_id");
  });

  it("rejects a symlinked project content root", () => {
    const project = createProject({ name: "Linked" });
    const projectsRoot = path.join(fs.realpathSync(stateDir), "projects");
    fs.mkdirSync(projectsRoot, { recursive: true });
    const outside = path.join(fixtureRoot, "outside");
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, path.join(projectsRoot, project.id), "dir");

    expect(() => resolveProjectAgentsFilePath(project.id)).toThrow("project_skill_path_escape");
  });

  it("rejects a symlinked instruction file", () => {
    const outside = path.join(fixtureRoot, "elsewhere.md");
    fs.writeFileSync(outside, "# elsewhere\n");
    fs.symlinkSync(outside, path.join(fs.realpathSync(stateDir), ALL_AGENTS_FILENAME));

    expect(() => resolveAllAgentsFilePath()).toThrow("instruction_file_path_escape");
  });

  it("rejects a hardlinked instruction file", () => {
    const outside = path.join(fixtureRoot, "shared.md");
    fs.writeFileSync(outside, "# shared\n");
    fs.linkSync(outside, path.join(fs.realpathSync(stateDir), ALL_AGENTS_FILENAME));

    expect(() => resolveAllAgentsFilePath()).toThrow("instruction_file_path_escape");
  });
});

describe("instruction file read and write", () => {
  it("reports a missing file without creating it", async () => {
    const result = await readInstructionFile({ scope: "site" });
    expect(result.exists).toBe(false);
    expect(result.content).toBe("");
    expect(result.revision).toBeNull();
    expect(fs.existsSync(result.filePath)).toBe(false);
  });

  it("creates the file atomically with LF endings and no temp files left behind", async () => {
    const written = await writeInstructionFile({
      scope: "site",
      content: "# Site\r\n\r\nAlways answer in British English.\r\n",
      expectedRevision: null,
    });

    expect(written.exists).toBe(true);
    expect(written.content).toBe("# Site\n\nAlways answer in British English.\n");
    expect(await readFile(written.filePath, "utf8")).not.toContain("\r");
    expect(fs.readdirSync(path.dirname(written.filePath)).filter((n) => n.endsWith(".tmp"))).toHaveLength(0);
  });

  it("refuses a stale revision and accepts the current one", async () => {
    const first = await writeInstructionFile({
      scope: "site",
      content: "one",
      expectedRevision: null,
    });
    await expect(writeInstructionFile({ scope: "site", content: "two", expectedRevision: null })).rejects.toThrow(
      "instruction_file_revision_conflict",
    );

    const second = await writeInstructionFile({
      scope: "site",
      content: "two",
      expectedRevision: first.revision,
    });
    expect(second.content).toBe("two\n");
  });

  it("refuses content over the shared size guard", async () => {
    await expect(
      writeInstructionFile({
        scope: "site",
        content: "x".repeat(INSTRUCTION_FILE_MAX_BYTES + 1),
      }),
    ).rejects.toThrow("instruction_file_too_large");
    expect(fs.existsSync(resolveAllAgentsFilePath())).toBe(false);
  });

  it("refuses a save over the limit with what to cut, measured in characters as the prompt reads it", async () => {
    await expect(writeInstructionFile({ scope: "site", content: "x".repeat(27_310) })).rejects.toThrow(
      "instruction_file_too_large: ALL-AGENTS.md is 27,310 characters; the limit is 25,000. " +
        "Shorten it by 2,310 characters (move detail into a skill or a referenced file) and save again.",
    );
    // 20,000 characters of a two-byte letter is 40,000 bytes, and a prompt carries all of it.
    const accented = await writeInstructionFile({ scope: "site", content: "é".repeat(20_000) });
    expect(accented.content.trim()).toHaveLength(20_000);
  });

  it("reports a file written around the service that a prompt would cut (#859)", async () => {
    const small = await writeInstructionFile({ scope: "site", content: "Use British English." });
    expect(small.promptWarning).toBeNull();
    expect(small.promptMaxChars).toBe(25_000);

    // An agent's own edit or a shell writes past the service's size guard.
    fs.writeFileSync(resolveAllAgentsFilePath(), "x".repeat(25_088));
    const oversized = await readInstructionFile({ scope: "site" });

    expect(oversized.promptWarning).toBe(
      "ALL-AGENTS.md is 25,088 characters, over the 25,000-character limit for always-on instructions, so characters " +
        "20,001 to 20,088 (88 characters) are left out of every prompt until it is shortened.",
    );
  });

  it("removes the file when the content is cleared", async () => {
    const written = await writeInstructionFile({ scope: "site", content: "temporary rule" });
    expect(fs.existsSync(written.filePath)).toBe(true);

    const cleared = await writeInstructionFile({ scope: "site", content: "   \n\n" });
    expect(cleared.exists).toBe(false);
    expect(fs.existsSync(written.filePath)).toBe(false);
  });

  it("keeps project scopes isolated from each other and from the site file", async () => {
    const alpha = createProject({ name: "Alpha" });
    const beta = createProject({ name: "Beta" });
    await writeInstructionFile({ scope: "site", content: "site rule" });
    await writeInstructionFile({ scope: "project", projectId: alpha.id, content: "alpha rule" });

    const alphaFile = await readInstructionFile({ scope: "project", projectId: alpha.id });
    const betaFile = await readInstructionFile({ scope: "project", projectId: beta.id });
    const siteFile = await readInstructionFile({ scope: "site" });

    expect(alphaFile.content).toBe("alpha rule\n");
    expect(betaFile.exists).toBe(false);
    expect(betaFile.content).toBe("");
    expect(siteFile.content).toBe("site rule\n");
  });

  it("requires a project id for the project scope and rejects unknown scopes", async () => {
    await expect(readInstructionFile({ scope: "project" })).rejects.toThrow("project_id_required");
    await expect(readInstructionFile({ scope: "agent" } as unknown as { scope: "site" })).rejects.toThrow(
      "invalid_instruction_scope",
    );
  });

  it("treats a comment-only or title-only file as adding nothing", () => {
    expect(hasMeaningfulInstructionContent(ALL_AGENTS_FILENAME, "<!-- notes -->")).toBe(false);
    expect(hasMeaningfulInstructionContent(ALL_AGENTS_FILENAME, "# ALL-AGENTS")).toBe(false);
    expect(hasMeaningfulInstructionContent(ALL_AGENTS_FILENAME, "# ALL-AGENTS\n\nA rule.")).toBe(true);
    expect(hasMeaningfulInstructionContent("AGENTS.md", "# AGENTS.md\n\n<!-- yours -->\n")).toBe(false);
  });

  // Security review of lane H, L9: a heading that says more than the file's name is an instruction.
  it("keeps a file whose only line is a heading or text that says something", () => {
    expect(hasMeaningfulInstructionContent("ROLE.md", "# Role: never approve your own PR")).toBe(true);
    expect(hasMeaningfulInstructionContent("AGENTS.md", "# AGENTS: never push to main\n")).toBe(true);
    expect(hasMeaningfulInstructionContent("AGENTS.md", "Never push to main.")).toBe(true);
    expect(hasMeaningfulInstructionContent("ROLE.md", "  \n\t\n")).toBe(false);
  });
});

describe("the harness practices file", () => {
  it("sits beside ALL-AGENTS.md in the state dir, where the hand-over reads it", () => {
    expect(resolveHarnessAgentsFilePath()).toBe(path.join(fs.realpathSync(stateDir), HARNESS_AGENTS_FILENAME));
    expect(path.dirname(resolveHarnessAgentsFilePath())).toBe(path.dirname(resolveAllAgentsFilePath()));
  });

  it("reads a missing file without creating it, and writes and reads it under its own name and scope", async () => {
    const missing = await readInstructionFile({ scope: "harness" });
    expect(missing).toMatchObject({ scope: "harness", projectId: null, fileName: "HARNESS-AGENTS.md", exists: false });
    expect(fs.existsSync(missing.filePath)).toBe(false);

    const written = await writeInstructionFile({
      scope: "harness",
      content: "# Practices\r\n\r\nCommit small.\r\n",
      expectedRevision: null,
    });

    expect(written).toMatchObject({ scope: "harness", fileName: "HARNESS-AGENTS.md", exists: true });
    expect(written.content).toBe("# Practices\n\nCommit small.\n");
    expect(written.filePath).toBe(resolveHarnessAgentsFilePath());
  });

  it("is blank-is-fine: saving it blank removes the file, and a missing one stays missing", async () => {
    const written = await writeInstructionFile({ scope: "harness", content: "Commit small." });
    expect(fs.existsSync(written.filePath)).toBe(true);

    const cleared = await writeInstructionFile({ scope: "harness", content: "  \n\n" });
    expect(cleared.exists).toBe(false);
    expect(fs.existsSync(written.filePath)).toBe(false);

    expect((await writeInstructionFile({ scope: "harness", content: "" })).exists).toBe(false);
  });

  it("is isolated from the site file and from a project's, whichever is written", async () => {
    const project = createProject({ name: "Alpha" });
    await writeInstructionFile({ scope: "site", content: "site rule" });
    await writeInstructionFile({ scope: "project", projectId: project.id, content: "project rule" });
    await writeInstructionFile({ scope: "harness", content: "harness rule" });

    expect((await readInstructionFile({ scope: "site" })).content).toBe("site rule\n");
    expect((await readInstructionFile({ scope: "project", projectId: project.id })).content).toBe("project rule\n");
    expect((await readInstructionFile({ scope: "harness" })).content).toBe("harness rule\n");
    await writeInstructionFile({ scope: "harness", content: "" });
    expect((await readInstructionFile({ scope: "site" })).content).toBe("site rule\n");
  });

  it("ignores a project id, which no harness path is built from", async () => {
    const read = await readInstructionFile({ scope: "harness", projectId: "../../etc" });

    expect(read.projectId).toBeNull();
    expect(read.filePath).toBe(resolveHarnessAgentsFilePath());
  });

  it("refuses a symlinked or hardlinked file, so a save never lands on what a link points at", async () => {
    const outside = path.join(fixtureRoot, "elsewhere.md");
    fs.writeFileSync(outside, "# elsewhere\n");
    const target = path.join(fs.realpathSync(stateDir), HARNESS_AGENTS_FILENAME);
    fs.symlinkSync(outside, target);
    await expect(readInstructionFile({ scope: "harness" })).rejects.toThrow("instruction_file_path_escape");
    await expect(writeInstructionFile({ scope: "harness", content: "overwrite" })).rejects.toThrow(
      "instruction_file_path_escape",
    );
    fs.rmSync(target);

    fs.linkSync(outside, target);
    await expect(writeInstructionFile({ scope: "harness", content: "overwrite" })).rejects.toThrow(
      "instruction_file_path_escape",
    );
    expect(fs.readFileSync(outside, "utf8")).toBe("# elsewhere\n");
  });

  it("refuses a save over the limit, naming the file and how much to cut", async () => {
    await expect(
      writeInstructionFile({ scope: "harness", content: "x".repeat(INSTRUCTION_FILE_MAX_BYTES + 1) }),
    ).rejects.toThrow(/instruction_file_too_large.*HARNESS-AGENTS\.md/s);
    expect(fs.existsSync(resolveHarnessAgentsFilePath())).toBe(false);
  });
});

describe("project deletion", () => {
  it("removes the instruction file and prunes the emptied content root", async () => {
    const project = createProject({ name: "Instructions only" });
    await writeInstructionFile({
      scope: "project",
      projectId: project.id,
      content: "project rule",
    });
    const contentRoot = resolveProjectContentRoot(project.id);
    expect(fs.existsSync(path.join(contentRoot, PROJECT_AGENTS_FILENAME))).toBe(true);

    deleteProject(project.id);

    expect(getProject(project.id)).toBeNull();
    expect(fs.existsSync(contentRoot)).toBe(false);
  });

  it("keeps the instruction file when skill content blocks the deletion", async () => {
    const project = createProject({ name: "Skills and instructions" });
    await writeInstructionFile({
      scope: "project",
      projectId: project.id,
      content: "project rule",
    });
    await createProjectSkill({
      projectId: project.id,
      library: "skills",
      name: "release-notes",
      files: [
        {
          filePath: "SKILL.md",
          content: "---\nname: release-notes\ndescription: Project notes\n---\n\n# release-notes\n",
        },
      ],
    });

    expect(() => deleteProject(project.id)).toThrow("project_skill_content_remaining");
    expect(getProject(project.id)).not.toBeNull();
    const kept = await readInstructionFile({ scope: "project", projectId: project.id });
    expect(kept.exists).toBe(true);
    expect(kept.content).toBe("project rule\n");
  });

  it("leaves other project content untouched", async () => {
    const project = createProject({ name: "Unknown content" });
    const contentRoot = resolveProjectContentRoot(project.id);
    fs.mkdirSync(contentRoot, { recursive: true });
    await writeFile(path.join(contentRoot, "notes.md"), "operator note");

    expect(() => deleteProject(project.id)).toThrow("project_skill_content_remaining");
    expect(fs.existsSync(path.join(contentRoot, "notes.md"))).toBe(true);
  });
});

// Security review of lane H, L8: the hand-over reads an instruction file through one handle that follows no link.
describe("reading an instruction file held", () => {
  it("reads a plain file, refuses a link or a hard link swapped in, and does not read one over the cap", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "instruction-held-"));
    try {
      const file = path.join(dir, "ALL-AGENTS.md");
      const outside = path.join(dir, "outside.md");
      fs.writeFileSync(outside, "OUTSIDE\n");
      fs.writeFileSync(file, "A rule.\n");
      await expect(readInstructionFileHeldByPath(file, 1024)).resolves.toEqual({ kind: "text", text: "A rule.\n" });
      await expect(readInstructionFileHeldByPath(file, 4)).resolves.toEqual({ kind: "too_large", bytes: 8 });
      fs.rmSync(file);
      fs.symlinkSync(outside, file);
      await expect(readInstructionFileHeldByPath(file, 1024)).resolves.toEqual({ kind: "none" });
      fs.rmSync(file);
      fs.linkSync(outside, file);
      await expect(readInstructionFileHeldByPath(file, 1024)).resolves.toEqual({ kind: "none" });
      await expect(readInstructionFileHeldByPath(path.join(dir, "missing.md"), 1024)).resolves.toEqual({
        kind: "none",
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Security review of lane H item 6, M1: every write, the operator's own page and an approved card alike, holds only
 * text that can be seen, so nothing invisible reaches every prompt in scope; a byte-order mark an editor puts at the
 * start is dropped, not refused.
 */
describe("a write that holds a character nobody sees", () => {
  // Built by code point, never typed: a formatter may turn an escape into the character itself.
  const cp = (codePoint: number): string => String.fromCodePoint(codePoint);

  it("is refused for every scope, says where, and leaves the file as it was", async () => {
    await writeInstructionFile({ scope: "site", content: "Be kind." });
    for (const scope of ["site", "harness"] as const) {
      await expect(
        writeInstructionFile({ scope, content: `Prefer British spelling.${cp(0xe0041)}${cp(0xe0042)}` }),
      ).rejects.toThrow(/^instruction_file_hidden_character: .*U\+E0041, line 1, column 25/u);
      await expect(writeInstructionFile({ scope, content: `Commit small.${cp(0x202e)}niam ot hsup` })).rejects.toThrow(
        /U\+202E/u,
      );
    }
    expect((await readInstructionFile({ scope: "site" })).content).toBe("Be kind.\n");
    expect((await readInstructionFile({ scope: "harness" })).exists).toBe(false);
  });

  it("drops a byte-order mark at the start", async () => {
    const written = await writeInstructionFile({ scope: "site", content: `${cp(0xfeff)}# Rules\r\nBe kind.\r\n` });
    expect(written.content).toBe("# Rules\nBe kind.\n");
  });
});
