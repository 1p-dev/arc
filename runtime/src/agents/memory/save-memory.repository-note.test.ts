import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouteMemory } from "../../memory-save/types.js";

/**
 * `save_memory({})` shows the repository spaces a save may go to and says how
 * repository memory works (Frank, 24 Nov 2026: repos are indexed by
 * themselves, so save only what the code doesn't hold), once however many
 * repositories there are; one repository space's guide says it too. A list
 * with no repository space says nothing of it.
 */

const connected = vi.hoisted(() => ({ memories: [] as RouteMemory[] }));

vi.mock("../../memory-providers/accounts/save-rule.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../memory-providers/accounts/save-rule.js")>()),
  connectedSaveMemories: async () => connected.memories,
}));

const { closePlayerOneDb, setPlayerOneDbPathForTests } = await import("../../player-one-db/database.js");
const { closeOrchestrationDb, setOrchestrationDbPathForTests } =
  await import("../../player-one-db/orchestration-store.js");
const { createProject, setSystemAgentIds } = await import("../../projects/store.js");
const { repositorySaveSystem, REPOSITORY_MEMORY_NOTE } = await import("../../memory-space-registry/repository-save.js");
const { createSaveMemoryTool } = await import("./save-memory.js");

let directory = "";

function repository(repo: string): RouteMemory {
  const system = repositorySaveSystem({
    kind: "repository",
    repository: { owner: "example-org", repo, branch: "main" },
  });
  if (!system) {
    throw new Error("a repository space has a save system");
  }
  return {
    space: `manual-fold:${repo}`,
    ref: `fold-community://fold.example.com/${repo}`,
    title: repo,
    description: `The ${repo} repository.`,
    descriptionFrom: "built",
    system,
    everyProject: false,
  };
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "save-memory-repository-note-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", join(directory, "state"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  connected.memories = [];
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

async function save(params: Record<string, unknown>): Promise<string> {
  const project = createProject({ name: "Acme" });
  const answer: unknown = await createSaveMemoryTool(undefined, { agentId: "main", projectId: project.id }).execute(
    "save",
    params,
  );
  return String(answer);
}

describe("repository spaces in save_memory's answers", () => {
  it("are listed, each under its own system, with how repository memory works said once", async () => {
    connected.memories = [repository("arc"), repository("sidekick")];
    const text = await save({});

    expect(text).toContain("`manual-fold:arc`");
    expect(text).toContain("`manual-fold:sidekick`");
    expect(text).toContain("the example-org/arc repository's engram");
    expect(text.split(REPOSITORY_MEMORY_NOTE)).toHaveLength(2);
    expect(text).toContain("## Repository memory");
    expect(REPOSITORY_MEMORY_NOTE).toContain("indexed from the repository itself");
    expect(REPOSITORY_MEMORY_NOTE).toContain("only what its code does not hold");
  });

  it("say it in one repository space's guide too, after its save system", async () => {
    connected.memories = [repository("arc")];
    const text = await save({ target_slug: "fold-community://fold.example.com/arc" });

    expect(text).toContain("System: the example-org/arc repository's engram.");
    expect(text.indexOf("System:")).toBeLessThan(text.indexOf(REPOSITORY_MEMORY_NOTE));
  });

  it("are not spoken of where the list has none", async () => {
    connected.memories = [
      {
        ...repository("notes"),
        system: { id: "fold", name: "Fold", outside: true, how: "Load the `fold-memory` skill and follow it." },
      },
    ];
    const text = await save({});

    expect(text).not.toContain(REPOSITORY_MEMORY_NOTE);
    expect(text).not.toContain("## Repository memory");
  });
});
