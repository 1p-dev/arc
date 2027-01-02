import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

/**
 * Every `context_search` lists the project's skills inside a two-second
 * deadline. Read one after another, each file read waits its own turn on a busy
 * gateway's event loop, so the listing's time grew with the number of skills.
 * What is pinned is that shape, not a clock: no skill's manifest is answered
 * here until every skill's has been asked for, so a listing that reads them in
 * a row never ends.
 */

const gate = vi.hoisted(() => ({
  expected: 0,
  asked: 0,
  open: undefined as (() => void) | undefined,
  allAsked: Promise.resolve(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const lstat = async (target: unknown, ...rest: unknown[]) => {
    if (gate.expected > 0 && String(target).endsWith("SKILL.md")) {
      gate.asked += 1;
      if (gate.asked === gate.expected) {
        gate.open?.();
      }
      await gate.allAsked;
    }
    return await (actual.lstat as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
  };
  return { ...actual, lstat, default: { ...actual, lstat } };
});

const { closePlayerOneDb, setPlayerOneDbPathForTests } = await import("../player-one-db/database.js");
const { createProjectSkill, listProjectSkills } = await import("./skills-store.js");
const { createProject } = await import("./store.js");

let fixtureRoot = "";

beforeEach(async () => {
  fixtureRoot = await mkdtemp(path.join(os.tmpdir(), "project-skills-together-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(fixtureRoot, "state"));
  setPlayerOneDbPathForTests(path.join(fixtureRoot, "1p.db"));
});

afterEach(async () => {
  gate.expected = 0;
  gate.asked = 0;
  gate.open?.();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  vi.unstubAllEnvs();
  await rm(fixtureRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 10 });
});

it("asks for every skill of a project, in both libraries, before any has answered", async () => {
  const project = createProject({ name: "Acme" });
  const names = ["alpha", "bravo", "charlie", "delta"];
  for (const [index, name] of names.entries()) {
    await createProjectSkill({
      projectId: project.id,
      library: index % 2 === 0 ? "skills" : "skill-data",
      name,
      files: [{ filePath: "SKILL.md", content: `---\nname: ${name}\ndescription: The ${name} skill\n---\n\nBody.\n` }],
    });
  }
  gate.allAsked = new Promise((resolve) => {
    gate.open = resolve;
  });
  gate.expected = names.length;

  const listed = await listProjectSkills(project.id);

  expect(listed.map((skill) => skill.name)).toEqual(names);
}, 10_000);
