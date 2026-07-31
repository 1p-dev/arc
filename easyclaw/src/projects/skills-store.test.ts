import fs from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeEasyDb, setEasyDbPathForTests } from "../easy-db/database.js";
import { onProjectsChanged } from "./events.js";
import {
  PROJECT_SKILL_BUNDLE_LIMITS,
  appendProjectSkillNote,
  copyProjectSkill,
  createProjectSkill,
  deleteProjectSkillPermanently,
  getProjectSkill,
  listProjectSkills,
  moveProjectSkill,
  parseProjectSkillEntityId,
  projectSkillEntityId,
  readProjectSkillFile,
  readProjectSkillsConfig,
  replaceProjectSkillNotes,
  resolveProjectContentRoot,
  resolveProjectSkill,
  resolveProjectSkillDirectory,
  restoreTrashedProjectSkill,
  setProjectSkillVisibility,
  trashProjectSkill,
  updateProjectSkill,
  writeProjectSkillsConfig,
  type ProjectSkillRef,
  type ProjectSkillWriteInput,
} from "./skills-store.js";
import { createProject, deleteProject, getProject } from "./store.js";

let fixtureRoot = "";
let previousStateDir: string | undefined;

function skillMarkdown(name: string, body = "Follow the project instructions."): string {
  return `---\nname: ${name}\ndescription: Project-local ${name}\n---\n\n# ${name}\n\n${body}\n`;
}

function writeInput(
  ref: ProjectSkillRef,
  body = skillMarkdown(ref.name),
  extraFiles: ProjectSkillWriteInput["files"] = [],
): ProjectSkillWriteInput {
  return {
    ...ref,
    files: [{ filePath: "SKILL.md", content: body }, ...extraFiles],
  };
}

beforeEach(async () => {
  fixtureRoot = await mkdtemp(path.join(os.tmpdir(), "project-skills-store-"));
  previousStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = path.join(fixtureRoot, "state");
  setEasyDbPathForTests(path.join(fixtureRoot, "easy.db"));
});

afterEach(async () => {
  closeEasyDb();
  setEasyDbPathForTests(null);
  if (previousStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
  else process.env.OPENCLAW_STATE_DIR = previousStateDir;
  await rm(fixtureRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 10 });
});

describe("project skill store", () => {
  it("stores searchable and routed skills by immutable project id with lazy file reads", async () => {
    const project = createProject({ name: "Alpha" });
    const searchable = { projectId: project.id, library: "skills", name: "release-notes" } as const;
    const routed = {
      projectId: project.id,
      library: "skill-data",
      name: "release-format",
    } as const;
    const listener = vi.fn();
    const unsubscribe = onProjectsChanged(listener);

    await createProjectSkill(
      writeInput(searchable, skillMarkdown(searchable.name), [
        { filePath: "references/template.md", content: "# Template\n" },
      ]),
    );
    await createProjectSkill(writeInput(routed));
    const items = await listProjectSkills(project.id);

    expect(items).toEqual([
      expect.objectContaining({ ...routed, visibility: "routed" }),
      expect.objectContaining({ ...searchable, visibility: "search" }),
    ]);
    expect(Object.keys(items[0]!)).toEqual([
      "projectId",
      "library",
      "name",
      "visibility",
      "updatedAt",
    ]);
    const resolved = await resolveProjectSkill(project.id, searchable.name);
    expect(resolved).toMatchObject({
      ...searchable,
      directoryPath: resolveProjectSkillDirectory(searchable),
      skillFilePath: path.join(resolveProjectSkillDirectory(searchable), "SKILL.md"),
    });
    expect(
      (await readProjectSkillFile({ ...searchable, filePath: "SKILL.md" })).toString("utf8"),
    ).toContain("Project-local release-notes");
    expect(
      (
        await readProjectSkillFile({
          ...searchable,
          filePath: "references/template.md",
        })
      ).toString("utf8"),
    ).toBe("# Template\n");
    expect(projectSkillEntityId(searchable)).toBe(
      `project-skill:${project.id}:skills:release-notes`,
    );
    expect(parseProjectSkillEntityId(projectSkillEntityId(searchable))).toEqual(searchable);

    unsubscribe();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenNthCalledWith(1, {
      action: "skills_changed",
      projectId: project.id,
      projectIds: [project.id],
      skillName: searchable.name,
      skillLibrary: searchable.library,
    });
  });

  it("validates names, cross-library collisions, files, limits and security scans", async () => {
    const project = createProject({ name: "Validation" });
    const ref = { projectId: project.id, library: "skills", name: "safe-skill" } as const;

    await expect(createProjectSkill(writeInput({ ...ref, name: "Not-Kebab" }))).rejects.toThrow(
      "invalid_project_skill_name",
    );
    await expect(createProjectSkill(writeInput({ ...ref, name: "nano-loop" }))).rejects.toThrow(
      "protected_project_skill_name",
    );
    await expect(
      createProjectSkill(writeInput({ ...ref, name: "sandbox-agent-core" })),
    ).rejects.toThrow("protected_project_skill_name");
    await expect(
      createProjectSkill({
        ...ref,
        files: [{ filePath: "../SKILL.md", content: skillMarkdown(ref.name) }],
      }),
    ).rejects.toThrow("invalid_project_skill_file_path");
    await expect(
      createProjectSkill({
        ...ref,
        files: [{ filePath: ".hidden.js", content: "export const ok = true" }],
      }),
    ).rejects.toThrow("project_skill_scanner_bypass_path");
    await expect(
      createProjectSkill({
        ...ref,
        files: [{ filePath: "notes.md", content: "missing manifest" }],
      }),
    ).rejects.toThrow("project_skill_manifest_required");
    await expect(
      createProjectSkill(writeInput(ref, skillMarkdown("different-name"))),
    ).rejects.toThrow("project_skill_name_mismatch");
    await expect(
      createProjectSkill(
        writeInput(ref, skillMarkdown(ref.name), [
          { filePath: "danger.js", content: 'const result = eval("2 + 2");\n' },
        ]),
      ),
    ).rejects.toThrow("project_skill_security_scan_failed");
    await expect(
      createProjectSkill(
        writeInput(ref, skillMarkdown(ref.name), [
          {
            filePath: "large.bin",
            content: new Uint8Array(PROJECT_SKILL_BUNDLE_LIMITS.maxFileBytes + 1),
          },
        ]),
      ),
    ).rejects.toThrow("project_skill_file_too_large");
    await expect(
      createProjectSkill({
        ...ref,
        files: Array.from({ length: PROJECT_SKILL_BUNDLE_LIMITS.maxFiles + 1 }, (_, index) => ({
          filePath: index === 0 ? "SKILL.md" : `file-${index}.txt`,
          content: index === 0 ? skillMarkdown(ref.name) : "",
        })),
      }),
    ).rejects.toThrow("project_skill_bundle_too_many_files");

    await createProjectSkill(writeInput(ref));
    await expect(
      createProjectSkill(
        writeInput({
          projectId: project.id,
          library: "skill-data",
          name: ref.name,
        }),
      ),
    ).rejects.toThrow("project_skill_name_collision");
    expect(await getProjectSkill(ref)).toMatchObject({ visibility: "search" });
  });

  it("keeps the previous bundle when a staged update fails and serializes concurrent writes", async () => {
    const project = createProject({ name: "Atomic" });
    const ref = { projectId: project.id, library: "skills", name: "atomic-skill" } as const;
    await createProjectSkill(writeInput(ref, skillMarkdown(ref.name, "original")));

    await expect(
      updateProjectSkill(
        writeInput(ref, skillMarkdown(ref.name, "unsafe"), [
          { filePath: "unsafe.ts", content: 'eval("bad")' },
        ]),
      ),
    ).rejects.toThrow("project_skill_security_scan_failed");
    expect(
      (await readProjectSkillFile({ ...ref, filePath: "SKILL.md" })).toString("utf8"),
    ).toContain("original");

    await Promise.all([
      updateProjectSkill(writeInput(ref, skillMarkdown(ref.name, "first"))),
      updateProjectSkill(writeInput(ref, skillMarkdown(ref.name, "second"))),
    ]);
    expect(
      (await readProjectSkillFile({ ...ref, filePath: "SKILL.md" })).toString("utf8"),
    ).toContain("second");

    const auditPath = path.join(
      process.env.OPENCLAW_STATE_DIR!,
      "projects",
      ".project-skills",
      "audit.jsonl",
    );
    const actions = (await readFile(auditPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { action: string }).action);
    expect(actions).toEqual(["create", "update", "update"]);
  });

  it("appends project notes through the atomic audited lifecycle and deduplicates lessons", async () => {
    const project = createProject({ name: "Notes" });
    const ref = { projectId: project.id, library: "skills", name: "note-skill" } as const;
    await createProjectSkill(writeInput(ref));

    await expect(appendProjectSkillNote({
      ...ref,
      entry: "- Jul 14th 2026 [workflow] Follow the project approval sequence.",
    })).resolves.toEqual({ written: true });
    await expect(appendProjectSkillNote({
      ...ref,
      entry: "- Jul 14th 2026 [workflow] Always follow the project approval sequence.",
    })).resolves.toEqual({ written: false, reason: "duplicate_lesson_recent" });
    expect((await readProjectSkillFile({ ...ref, filePath: "NOTES.md" })).toString("utf8"))
      .toContain("Follow the project approval sequence.");

    const auditPath = path.join(
      process.env.OPENCLAW_STATE_DIR!,
      "projects",
      ".project-skills",
      "audit.jsonl",
    );
    const actions = (await readFile(auditPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { action: string }).action);
    expect(actions).toEqual(["create", "note"]);
  });

  it("replaces and clears project notes wholesale through the audited lifecycle", async () => {
    const project = createProject({ name: "Notes replace" });
    const ref = { projectId: project.id, library: "skills", name: "replace-skill" } as const;
    await createProjectSkill(writeInput(ref));
    await appendProjectSkillNote({
      ...ref,
      entry: "- Jul 31st 2026 [workflow] Original entry to be replaced.",
    });

    await expect(replaceProjectSkillNotes({
      ...ref,
      content: "- Jul 31st 2026 [workflow] The only entry kept.",
    })).resolves.toEqual({ written: true, cleared: false });
    expect((await readProjectSkillFile({ ...ref, filePath: "NOTES.md" })).toString("utf8"))
      .toBe("- Jul 31st 2026 [workflow] The only entry kept.\n");

    await expect(replaceProjectSkillNotes({ ...ref, content: "" }))
      .resolves.toEqual({ written: true, cleared: true });
    const notesPath = path.join(resolveProjectSkillDirectory(ref), "NOTES.md");
    await expect(readFile(notesPath, "utf8")).rejects.toThrow();

    await expect(replaceProjectSkillNotes({
      ...ref,
      content: `- ${"x".repeat(40_000)}`,
    })).rejects.toThrow("invalid_project_skill_notes_content");
  });

  it("validates and persists disjoint force/hint visibility only for searchable skills", async () => {
    const project = createProject({ name: "Visibility" });
    const searchable = { projectId: project.id, library: "skills", name: "visible-skill" } as const;
    const routed = { projectId: project.id, library: "skill-data", name: "routed-child" } as const;
    await createProjectSkill(writeInput(searchable));
    await createProjectSkill(writeInput(routed));

    await expect(
      writeProjectSkillsConfig(project.id, {
        version: 1,
        forceLoaded: [searchable.name],
        hinted: [searchable.name],
      }),
    ).rejects.toThrow("project_skill_visibility_conflict");
    await expect(
      writeProjectSkillsConfig(project.id, {
        version: 1,
        forceLoaded: ["missing-skill"],
        hinted: [],
      }),
    ).rejects.toThrow("project_skill_visibility_target_not_found");
    await expect(
      setProjectSkillVisibility({
        projectId: project.id,
        name: routed.name,
        visibility: "hint",
      }),
    ).rejects.toThrow("invalid_project_skill_visibility");

    await setProjectSkillVisibility({
      projectId: project.id,
      name: searchable.name,
      visibility: "force",
    });
    expect(await readProjectSkillsConfig(project.id)).toEqual({
      version: 1,
      forceLoaded: [searchable.name],
      hinted: [],
    });
    expect(await getProjectSkill(searchable)).toMatchObject({ visibility: "force" });
    await setProjectSkillVisibility({
      projectId: project.id,
      name: searchable.name,
      visibility: "search",
    });
    expect(await readProjectSkillsConfig(project.id)).toEqual({
      version: 1,
      forceLoaded: [],
      hinted: [],
    });
  });

  it("copies, moves, trashes, restores and permanently deletes without leaking visibility", async () => {
    const sourceProject = createProject({ name: "Source" });
    const destinationProject = createProject({ name: "Destination" });
    const source = {
      projectId: sourceProject.id,
      library: "skills",
      name: "portable-skill",
    } as const;
    await createProjectSkill(writeInput(source));
    await setProjectSkillVisibility({
      projectId: sourceProject.id,
      name: source.name,
      visibility: "force",
    });

    const copy = {
      projectId: destinationProject.id,
      library: "skills",
      name: "copied-skill",
    } as const;
    await copyProjectSkill({ source, destination: copy });
    expect(await getProjectSkill(copy)).toMatchObject({ visibility: "search" });
    expect((await readProjectSkillFile({ ...copy, filePath: "SKILL.md" })).toString("utf8"))
      .toContain("name: copied-skill");

    const moved = {
      projectId: destinationProject.id,
      library: "skills",
      name: "moved-skill",
    } as const;
    await moveProjectSkill({ source, destination: moved });
    expect(await getProjectSkill(source)).toBeNull();
    expect(await getProjectSkill(moved)).toMatchObject({ visibility: "force" });
    expect((await readProjectSkillFile({ ...moved, filePath: "SKILL.md" })).toString("utf8"))
      .toContain("name: moved-skill");
    expect(fs.existsSync(resolveProjectContentRoot(sourceProject.id))).toBe(false);

    const trash = await trashProjectSkill(moved);
    expect(await getProjectSkill(moved)).toBeNull();
    const restoredRef = { ...moved, name: "restored-skill" } as const;
    const restored = await restoreTrashedProjectSkill({
      trashId: trash.trashId,
      destination: restoredRef,
    });
    expect(restored).toMatchObject({ ...restoredRef, visibility: "force" });
    expect(
      (await readProjectSkillFile({ ...restoredRef, filePath: "SKILL.md" })).toString("utf8"),
    ).toContain("name: restored-skill");
    await deleteProjectSkillPermanently(restoredRef);
    expect(await getProjectSkill(restoredRef)).toBeNull();
    expect(await listProjectSkills(destinationProject.id)).toEqual([expect.objectContaining(copy)]);
  });

  it("rejects links, hard links and realpath escapes in existing bundles", async () => {
    const project = createProject({ name: "Containment" });
    const ref = { projectId: project.id, library: "skills", name: "contained-skill" } as const;
    await createProjectSkill(writeInput(ref));
    const skillDirectory = resolveProjectSkillDirectory(ref);
    const outsideDirectory = path.join(fixtureRoot, "outside");
    fs.mkdirSync(outsideDirectory);
    fs.writeFileSync(path.join(outsideDirectory, "secret.txt"), "secret");

    const junctionPath = path.join(skillDirectory, "escape");
    fs.symlinkSync(outsideDirectory, junctionPath, "junction");
    await expect(readProjectSkillFile({ ...ref, filePath: "escape/secret.txt" })).rejects.toThrow(
      "project_skill_links_not_allowed",
    );
    await expect(
      copyProjectSkill({
        source: ref,
        destination: { ...ref, name: "unsafe-copy" },
      }),
    ).rejects.toThrow("project_skill_links_not_allowed");
    fs.rmSync(junctionPath, { recursive: true, force: true });

    const outsideFile = path.join(outsideDirectory, "hard-source.txt");
    fs.writeFileSync(outsideFile, "linked");
    fs.linkSync(outsideFile, path.join(skillDirectory, "hard-link.txt"));
    await expect(
      copyProjectSkill({
        source: ref,
        destination: { ...ref, name: "hard-copy" },
      }),
    ).rejects.toThrow("project_skill_links_not_allowed");
  });

  it("blocks project deletion until all skill, note and unknown content has been handled", async () => {
    const project = createProject({ name: "Delete guard" });
    const ref = { projectId: project.id, library: "skills", name: "guarded-skill" } as const;
    await createProjectSkill(writeInput(ref));

    expect(() => deleteProject(project.id)).toThrow("project_skill_content_remaining");
    expect(getProject(project.id)).not.toBeNull();
    await trashProjectSkill(ref);
    expect(fs.existsSync(resolveProjectContentRoot(project.id))).toBe(false);
    deleteProject(project.id);
    expect(getProject(project.id)).toBeNull();

    const unknownProject = createProject({ name: "Unknown content" });
    const unknownRoot = resolveProjectContentRoot(unknownProject.id);
    fs.mkdirSync(path.join(unknownRoot, "notes"), { recursive: true });
    await writeFile(path.join(unknownRoot, "notes", "README.md"), "project note");
    expect(() => deleteProject(unknownProject.id)).toThrow("project_skill_content_remaining");
    await rm(unknownRoot, { recursive: true, force: true });
    deleteProject(unknownProject.id);
    expect(getProject(unknownProject.id)).toBeNull();
  });
});
