/**
 * A force-loaded skill that resolves to nothing is a structured warning with
 * the agent and the names (#899), not only an absence the model may or may not
 * notice. The prompt is rebuilt every turn, so the line is written once per
 * change in an agent's set of misses, and again when a fixed miss comes back.
 *
 * The precedence chain is stubbed to answer hit or miss by name; the warning is
 * read where it lands, the runtime log line.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stubs = vi.hoisted(() => ({ unresolvable: new Set<string>() }));

vi.mock("./resolution-context.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveActiveProjectId: () => undefined,
}));
vi.mock("./resolution.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  catalogSkillMeta: async () => null,
  resolveSkillWithContext: async (name: string) =>
    stubs.unresolvable.has(name)
      ? null
      : { dir: `/skills/${name}`, skillFile: `/skills/${name}/SKILL.md`, content: `# ${name}`, source: "global" },
}));
vi.mock("../../sessions/session-skill-state.js", () => ({ getLoadedSkills: () => [] }));

const { resetForceLoadMissReportsForTest, resolveSkillVisibilityFromInputs } = await import("./visibility.js");

function resolveFor(agentId: string, forceLoaded: string[]) {
  return resolveSkillVisibilityFromInputs(
    {
      effective: { forceLoaded, hinted: [] },
      isSandbox: false,
      modeForced: [],
      searchIndex: [],
      discoverWorkspaceSkills: async () => [],
      discoverProjectSkills: async () => [],
    },
    agentId,
    `agent:${agentId}:main`,
  );
}

let warnings: string[];

beforeEach(() => {
  resetForceLoadMissReportsForTest();
  stubs.unresolvable = new Set(["job-worker-analytics"]);
  warnings = [];
  vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
    warnings.push(String(line));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a force-loaded skill that resolves to nothing", () => {
  it("is left out of the prompt and reported as one structured warning", async () => {
    const visibility = await resolveFor("analyst", ["nano-loop", "job-worker-analytics"]);

    expect(visibility.forceLoaded.map((skill) => skill.name)).toEqual(["nano-loop"]);
    const misses = warnings.filter((line) => line.includes("evt=skill-load-miss"));
    expect(misses).toHaveLength(1);
    expect(misses[0]).toContain("[skills] lvl=warn evt=skill-load-miss");
    expect(misses[0]).toContain("agent=analyst");
    expect(misses[0]).toContain("missing=job-worker-analytics");
  });

  it("is reported once per change, not on every turn, and again when it comes back", async () => {
    await resolveFor("analyst", ["job-worker-analytics"]);
    await resolveFor("analyst", ["job-worker-analytics"]);
    // Another agent's misses are its own line.
    await resolveFor("writer", ["job-worker-analytics"]);
    expect(warnings.filter((line) => line.includes("evt=skill-load-miss"))).toHaveLength(2);

    // Fixed: nothing to say.
    stubs.unresolvable.clear();
    await resolveFor("analyst", ["job-worker-analytics"]);
    expect(warnings.filter((line) => line.includes("evt=skill-load-miss"))).toHaveLength(2);

    // Broken again: said again.
    stubs.unresolvable.add("job-worker-analytics");
    await resolveFor("analyst", ["job-worker-analytics"]);
    expect(warnings.filter((line) => line.includes("agent=analyst"))).toHaveLength(2);
  });

  it("says nothing when everything resolves", async () => {
    await resolveFor("coder", ["nano-loop", "job-worker-code"]);

    expect(warnings.filter((line) => line.includes("evt=skill-load-miss"))).toEqual([]);
  });
});
