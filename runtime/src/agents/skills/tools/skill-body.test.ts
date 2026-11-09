import { describe, expect, it } from "vitest";
import type { ResolvedSkill } from "../resolution.js";
import {
  appendNoteSections,
  formatAttachedNotes,
  formatSkillBody,
  type LimitNote,
  type SkillNoteSources,
} from "./skill-body.js";

const noLimit: LimitNote = (content) => ({
  content,
  truncated: false,
  sourceBytes: content.length,
  loadedBytes: content.length,
  omittedBytes: 0,
  limitBytes: 4096,
});

const cutAtFive: LimitNote = (content) => ({
  content: content.slice(0, 5),
  truncated: content.length > 5,
  sourceBytes: content.length,
  loadedBytes: Math.min(5, content.length),
  omittedBytes: Math.max(0, content.length - 5),
  limitBytes: 5,
});

const hit: ResolvedSkill = {
  dir: "/work/skills/demo",
  skillFile: "/work/skills/demo/SKILL.md",
  source: "workspace",
  content: "---\nname: demo\ndescription: A demo.\n---\n\n# Demo\n\nDo the thing.\n",
};

const notes: SkillNoteSources = { shared: "shared lesson", user: "user lesson", project: "project lesson" };

describe("formatSkillBody", () => {
  it("opens with the source line, drops the frontmatter, and attaches shared, user, then project notes", () => {
    const body = formatSkillBody({ limitSkillNoteForLoad: noLimit, name: "demo", hit, notes });
    expect(body.startsWith("Source: workspace (`/work/skills/demo/SKILL.md`)\n\n# Demo\n\nDo the thing.\n")).toBe(true);
    expect(body).not.toContain("description: A demo.");
    const order = [
      "## Skill notes from shared folder",
      "## Skill notes from user's folder",
      "## Skill notes from project",
    ].map((heading) => body.indexOf(heading));
    expect(order.every((index) => index > 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(body).toContain("shared lesson");
    expect(body).toContain('save_memory({ skill: "demo", scope: "shared", notes: "<full text to keep>" })');
  });

  it("is the body alone when no notes attach", () => {
    const body = formatSkillBody({
      limitSkillNoteForLoad: noLimit,
      name: "demo",
      hit,
      notes: { shared: null, user: null, project: null },
    });
    expect(body).toBe("Source: workspace (`/work/skills/demo/SKILL.md`)\n\n# Demo\n\nDo the thing.");
    expect(formatSkillBody({ limitSkillNoteForLoad: noLimit, name: "demo", hit, notes: null })).toBe(body);
  });

  it("puts the caller's lines after the source, and keeps the file whole for a caller that edits it", () => {
    // skills_load's shape: the same body as the search and a guide, with how
    // this caller saves a change, and the frontmatter only when it edits the file.
    const body = formatSkillBody({
      limitSkillNoteForLoad: noLimit,
      name: "demo",
      hit,
      notes: null,
      afterSource: "\nSaving changes: edit it.",
      keepFrontmatter: true,
    });
    expect(body).toBe(
      "Source: workspace (`/work/skills/demo/SKILL.md`)\nSaving changes: edit it.\n\n---\nname: demo\ndescription: A demo.\n---\n\n# Demo\n\nDo the thing.\n",
    );
  });

  it("hands notes upkeep to the owner for a sandboxed caller", () => {
    const body = formatSkillBody({ limitSkillNoteForLoad: noLimit, name: "demo", hit, notes, ownerOnly: true });
    expect(body).toContain("Only the owner may clean these shared notes");
    expect(body).not.toContain('save_memory({ skill: "demo", scope: "shared"');
  });

  it("applies the load limit to each note and warns that it was cut", () => {
    const body = formatSkillBody({ limitSkillNoteForLoad: cutAtFive, name: "demo", hit, notes });
    expect(body).toContain("Skill notes truncated for this load [skill=demo; scope=shared; sourceBytes=13;");
    expect(body).toContain("limitBytes=5]");
    expect(body).toContain("\n\nshare\n\n");
    expect(body).not.toContain("shared lesson");
  });

  it("names a project skill by its project, never by its storage path", () => {
    const body = formatSkillBody({
      limitSkillNoteForLoad: noLimit,
      name: "demo",
      hit: { ...hit, source: "project", projectId: "proj-1", dir: "/secret/projects/proj-1/skills/demo" },
      notes: null,
    });
    expect(body.startsWith("Source: project (project proj-1)\n\n")).toBe(true);
  });
});

describe("the notes sections skills_load shares", () => {
  it("are the sections formatSkillBody ends with", () => {
    const sections = formatAttachedNotes(noLimit, "demo", notes, false);
    expect(sections).toHaveLength(3);
    const body = formatSkillBody({ limitSkillNoteForLoad: noLimit, name: "demo", hit, notes });
    expect(body.endsWith(sections.join("\n"))).toBe(true);
  });

  it("join the content on a fresh line whether or not it ended with one", () => {
    expect(appendNoteSections("head", "content\n", ["## A"])).toBe("head\n## A");
    expect(appendNoteSections("head", "content", ["## A"])).toBe("head\n\n## A");
    expect(appendNoteSections("head", "content", [])).toBe("head");
  });

  it("tell a sandbox the owner cleans its notes", () => {
    const [shared] = formatAttachedNotes(noLimit, "demo", { shared: "x", user: null, project: null }, true);
    expect(shared).toContain("Only the owner may clean these shared notes");
  });
});
