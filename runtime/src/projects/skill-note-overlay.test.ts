import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  appendProjectSkillOverlayNote,
  createProjectSkill,
  getProjectSkill,
  readProjectSkillNotesAt,
  replaceProjectSkillOverlayNotes,
  resolveProjectSkill,
  resolveProjectSkillDirectory,
  type ProjectSkillRef,
} from "./skills-store.js";
import { createProject } from "./store.js";

let fixtureRoot = "";
let previousStateDir: string | undefined;

beforeEach(async () => {
  fixtureRoot = await mkdtemp(path.join(os.tmpdir(), "skill-note-overlay-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = path.join(fixtureRoot, "state");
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

function overlayRef(projectId: string, name = "connect-endpoint"): ProjectSkillRef {
  return { projectId, library: "skills", name };
}

describe("project note overlay (notes-only dirs for shared-skill bodies)", () => {
  it("first project-scoped save creates the notes-only dir and writes just the note", async () => {
    const project = createProject({ name: "Alpha" });
    const ref = overlayRef(project.id);
    const result = await appendProjectSkillOverlayNote({
      ...ref,
      entry: "- use endpoint api.client-a.com with header T-42",
    });
    expect(result).toEqual({ written: true });

    const dir = resolveProjectSkillDirectory(ref);
    await expect(stat(path.join(dir, "NOTES.md"))).resolves.toBeTruthy();
    await expect(stat(path.join(dir, "SKILL.md"))).rejects.toThrow();

    const read = await readProjectSkillNotesAt(ref);
    expect(read.content).toContain("api.client-a.com");
  });

  it("a notes-only overlay never becomes a body", async () => {
    const project = createProject({ name: "Alpha" });
    const ref = overlayRef(project.id);
    await appendProjectSkillOverlayNote({ ...ref, entry: "- project fact" });
    expect(await getProjectSkill(ref)).toBeNull();
    expect(await resolveProjectSkill(project.id, ref.name)).toBeNull();
  });

  it("dedups near-identical lessons and enforces the byte cap", async () => {
    const project = createProject({ name: "Alpha" });
    const ref = overlayRef(project.id);
    await appendProjectSkillOverlayNote({ ...ref, entry: "- always retry 429 responses with backoff" });
    const dup = await appendProjectSkillOverlayNote({ ...ref, entry: "- always retry the 429 responses with backoff" });
    expect(dup).toEqual({ written: false, reason: "duplicate_lesson_recent" });

    const huge = await replaceProjectSkillOverlayNotes({ ...ref, content: `- ${"x".repeat(5000)}` });
    expect(huge.written).toBe(false);
  });

  it("clearing an overlay removes the file and prunes the empty dir", async () => {
    const project = createProject({ name: "Alpha" });
    const ref = overlayRef(project.id);
    await appendProjectSkillOverlayNote({ ...ref, entry: "- temporary" });
    const cleared = await replaceProjectSkillOverlayNotes({ ...ref, content: "" });
    expect(cleared).toEqual({ written: true, cleared: true });
    await expect(stat(resolveProjectSkillDirectory(ref))).rejects.toThrow();
  });

  it("delegates to the bundle note path when a real project body exists", async () => {
    const project = createProject({ name: "Alpha" });
    const ref = overlayRef(project.id, "owned-skill");
    await createProjectSkill({
      ...ref,
      files: [{ filePath: "SKILL.md", content: `---\nname: owned-skill\ndescription: d\n---\nbody\n` }],
    });
    const result = await appendProjectSkillOverlayNote({ ...ref, entry: "- bundle lesson" });
    expect(result).toEqual({ written: true });
    const read = await readProjectSkillNotesAt(ref);
    expect(read.content).toContain("bundle lesson");
    expect(await getProjectSkill(ref)).not.toBeNull();
  });

  it("an overlay dir never breaks the project skills listing", async () => {
    const project = createProject({ name: "Alpha" });
    await createProjectSkill({
      projectId: project.id,
      library: "skills",
      name: "real-skill",
      files: [{ filePath: "SKILL.md", content: `---\nname: real-skill\ndescription: d\n---\nbody\n` }],
    });
    await appendProjectSkillOverlayNote({ ...overlayRef(project.id), entry: "- overlay fact" });
    const { listProjectSkills } = await import("./skills-store.js");
    const listed = await listProjectSkills(project.id);
    expect(listed.map((s) => s.name)).toEqual(["real-skill"]);
  });

  it("path escapes are rejected", async () => {
    const project = createProject({ name: "Alpha" });
    await expect(
      appendProjectSkillOverlayNote({ projectId: project.id, library: "skills", name: "../escape", entry: "- x" }),
    ).rejects.toThrow();
  });
});
