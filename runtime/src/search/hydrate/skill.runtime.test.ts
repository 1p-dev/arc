import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readSkillNoteSources } from "../../agents/skills/notes.js";
import { readScopeNoteOverlay } from "../../agents/skills/project-skill-scope.js";
import { resolveSkillWithContext, type ResolvedSkill } from "../../agents/skills/resolution.js";
import { discoverWorkspaceSkills } from "../../agents/skills/sync.js";
import { contentDigest } from "./record.js";
import { currentSkillDigest, loadSkillBody } from "./skill.runtime.js";

vi.mock("../../agents/skills/resolution.js", () => ({ resolveSkillWithContext: vi.fn() }));
vi.mock("../../agents/skills/sync.js", () => ({ discoverWorkspaceSkills: vi.fn() }));
vi.mock("../../agents/skills/project-skill-scope.js", () => ({
  projectSkillScope: vi.fn(() => ({ scope: true })),
  readScopeNoteOverlay: vi.fn(async () => null),
}));
vi.mock("../../agents/skills/notes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/skills/notes.js")>()),
  readSkillNoteSources: vi.fn(),
}));

const mockedResolve = vi.mocked(resolveSkillWithContext);
const mockedNotes = vi.mocked(readSkillNoteSources);
const mockedOverlay = vi.mocked(readScopeNoteOverlay);

const ctx = { agentId: "main", sessionKey: "agent:main:aa:skill", workspaceDir: "/work" };

const SKILL: ResolvedSkill = {
  dir: "/work/skills/demo",
  skillFile: "/work/skills/demo/SKILL.md",
  source: "workspace",
  content: "---\nname: demo\n---\n\n# Demo\n\nDo the thing.\n",
};

function resolves(
  skill: ResolvedSkill | null,
  notes = { shared: null, user: null, project: null } as {
    shared: string | null;
    user: string | null;
    project: string | null;
  },
) {
  mockedResolve.mockResolvedValue(skill);
  mockedNotes.mockResolvedValue({ ...notes });
}

describe("the skill as the hydrated search inlines it", () => {
  beforeEach(() => {
    mockedOverlay.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("is the source line, the body without frontmatter and the attached notes, resolved as skills_load resolves", async () => {
    resolves(SKILL, { shared: "shared lesson", user: null, project: null });
    const loaded = await loadSkillBody(ctx, "demo");
    expect(loaded?.body.startsWith("Source: workspace (`/work/skills/demo/SKILL.md`)\n\n# Demo\n\nDo the thing.")).toBe(
      true,
    );
    expect(loaded?.body).not.toContain("name: demo");
    expect(loaded?.body).toContain("## Skill notes from shared folder");
    expect(loaded?.body).toContain("shared lesson");
    expect(mockedResolve).toHaveBeenCalledWith(
      "demo",
      { sessionKey: "agent:main:aa:skill", workspaceDir: "/work", agentId: "main" },
      { workspaceRescue: discoverWorkspaceSkills },
    );
    expect(mockedNotes).toHaveBeenCalledWith("demo", {
      workspaceDir: "/work",
      workspaceSkillDir: "/work/skills/demo",
      projectSkillDir: undefined,
      includeShared: true,
    });
  });

  it("attaches the project's note overlay beside the other notes", async () => {
    resolves(SKILL, { shared: "shared lesson", user: null, project: null });
    mockedOverlay.mockResolvedValue("project overlay lesson");
    const loaded = await loadSkillBody(ctx, "demo");
    expect(loaded?.body).toContain("## Skill notes from project");
    expect(loaded?.body).toContain("project overlay lesson");
  });

  it("keeps a digest of the SKILL.md and its notes, sixteen hex characters", async () => {
    resolves(SKILL, { shared: "s", user: "u", project: null });
    const loaded = await loadSkillBody(ctx, "demo");
    expect(loaded?.digest).toMatch(/^[0-9a-f]{16}$/);
    expect(loaded?.digest).toBe(contentDigest(SKILL.content, "s", "u", null));
  });

  it("changes the digest when the skill or one of its notes changes, and not otherwise", async () => {
    resolves(SKILL, { shared: "s", user: null, project: null });
    const first = (await loadSkillBody(ctx, "demo"))!.digest;
    expect((await loadSkillBody(ctx, "demo"))!.digest).toBe(first);

    resolves(SKILL, { shared: "s edited", user: null, project: null });
    expect((await loadSkillBody(ctx, "demo"))!.digest).not.toBe(first);

    resolves({ ...SKILL, content: `${SKILL.content}More.\n` }, { shared: "s", user: null, project: null });
    expect((await loadSkillBody(ctx, "demo"))!.digest).not.toBe(first);
  });

  it("gives the record the digest the body carried, without formatting it again", async () => {
    resolves(SKILL, { shared: "s", user: null, project: null });
    expect(await currentSkillDigest(ctx, "demo")).toBe((await loadSkillBody(ctx, "demo"))!.digest);
  });

  it("is null, with no digest, for a skill that does not resolve", async () => {
    resolves(null);
    expect(await loadSkillBody(ctx, "ghost")).toBeNull();
    expect(await currentSkillDigest(ctx, "ghost")).toBeUndefined();
    expect(mockedNotes).not.toHaveBeenCalled();
  });
});
