import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The guide sender over its three reads: the catalogue's guide index, the
 * session's hydration record and the one skill loader. Each is stubbed at its
 * module; the rules themselves are expand.test.ts's.
 */

const guides = new Map<string, { name: string; sizeBytes: number }>();
const recorded: Array<Record<string, string>> = [];
let had = new Set<string>();
const reads = { record: 0 };

vi.mock("../catalog/wiring.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../catalog/wiring.js")>()),
  catalogGuideFor: async (tool: string) => guides.get(tool) ?? null,
}));
vi.mock("../project-skill-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../project-skill-scope.js")>()),
  projectSkillScope: () => ({ layers: [], ids: [], key: undefined }),
}));
vi.mock("../../../search/hydrate/record.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../search/hydrate/record.runtime.js")>()),
  readAlreadyHave: async () => {
    reads.record += 1;
    return { skills: had, tools: new Set<string>(), notes: new Set<string>() };
  },
  recordHydrated: async (_ctx: unknown, additions: { skills?: Record<string, string> }) => {
    recorded.push(additions.skills ?? {});
  },
}));
vi.mock("../../../search/hydrate/skill.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../search/hydrate/skill.runtime.js")>()),
  loadSkillBody: async (_ctx: unknown, name: string) =>
    name === "gone" ? null : { body: `${name} body`, digest: `d-${name}` },
}));

const { deliverGuides } = await import("./deliver.runtime.js");
const ctx = { agentId: "main", sessionKey: "agent:main:aa:g" };

describe("deliverGuides", () => {
  beforeEach(() => {
    guides.clear();
    recorded.length = 0;
    had = new Set();
    reads.record = 0;
  });

  it("sends a tool's guide, records it, and renders it under its tool", async () => {
    guides.set("panels", { name: "panels", sizeBytes: 9_000 });
    const out = await deliverGuides(ctx, ["panels"]);
    expect(out?.sent.map((g) => g.name)).toEqual(["panels"]);
    expect(out?.text).toBe("## Guide for panels: the panels skill\n\npanels body");
    expect(recorded).toEqual([{ panels: "d-panels" }]);
  });

  it("reads the session store only when a tool has a guide", async () => {
    expect(await deliverGuides(ctx, ["exec"])).toBeNull();
    expect(reads.record).toBe(0);
  });

  it("sends nothing the window already holds, and names an oversized guide instead", async () => {
    guides.set("panels", { name: "panels", sizeBytes: 9_000 });
    guides.set("ui_show", { name: "ui-cards", sizeBytes: 28_000 });
    had = new Set(["panels"]);
    const out = await deliverGuides(ctx, ["panels", "ui_show"]);
    expect(out?.sent).toEqual([]);
    expect(out?.text).toContain("- ui_show: its guide is the ui-cards skill (28 kB), too long to send with the tool.");
    expect(recorded).toEqual([]);
  });

  it("skips a guide whose body no longer resolves, and needs a session", async () => {
    guides.set("x", { name: "gone", sizeBytes: 1_000 });
    expect(await deliverGuides(ctx, ["x"])).toBeNull();
    expect(await deliverGuides({ agentId: "main" }, ["x"])).toBeNull();
  });
});
