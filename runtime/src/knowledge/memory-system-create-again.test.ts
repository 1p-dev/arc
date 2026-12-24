/**
 * A Memory Space whose registration failed part-way is completed by asking for
 * it again. Its folder and its row are there by then, but not its project
 * connection or its index: on Node 22.19.0 the step after the row threw
 * "column index out of range". That step is made to throw here, so the case
 * runs the same on every Node version. Real stores, a stand-in for Fold.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { createProject, getProjectLink, setSessionProjectId, setSystemAgentIds } from "../projects/store.js";

const level = vi.hoisted(() => ({ fails: false }));
vi.mock("../memory-space-registry/level.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../memory-space-registry/level.js")>();
  return {
    ...actual,
    recordInstanceMemorySpaceLevel(...args: Parameters<typeof actual.recordInstanceMemorySpaceLevel>): void {
      if (level.fails) {
        throw new Error("column index out of range");
      }
      actual.recordInstanceMemorySpaceLevel(...args);
    },
  };
});

/** One Fold project: empty until a reindex is asked for. */
const fold = vi.hoisted(() => ({
  project: null as { id: string; slug: string; root_path: string; memory_count: number } | null,
  reindexed: [] as string[],
}));
vi.mock("./fold-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./fold-client.js")>()),
  isFoldConfigured: () => true,
  getFoldClient: async () => ({
    async createProject(input: { slug: string; root_path: string }) {
      fold.project = { id: "fold-1", slug: input.slug, root_path: input.root_path, memory_count: 0 };
      return fold.project;
    },
    async getProject() {
      return fold.project;
    },
    async reindexProject(ref: string) {
      fold.reindexed.push(ref);
      fold.project!.memory_count = 1;
      return { job_id: "job-1" };
    },
  }),
}));

const { createMemorySystemCreateTool } = await import("./memory-system-create.js");
const { createMemorySystemAttachFoldTool } = await import("./memory-system-manage.js");
const { getMemorySystem, registerMemorySystem } = await import("./memory-systems.js");

const SESSION = "agent:main:aa:create-again";
let scratch = "";
let projectId = "";

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "memory-create-again-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(scratch, "state"));
  vi.stubEnv("FOLD_WORKSPACE_PREFIX", "");
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  setOrchestrationDbPathForTests(path.join(scratch, "orchestration.db"));
  setSystemAgentIds([]);
  projectId = createProject({ name: "Launches" }).id;
  setSessionProjectId(SESSION, projectId);
  level.fails = false;
  fold.project = null;
  fold.reindexed = [];
});

afterEach(() => {
  setSystemAgentIds([]);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  vi.unstubAllEnvs();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("a Memory Space whose registration failed part-way", () => {
  it("is completed by creating it again: its project, its index, and the notes it was given", async () => {
    const create = () =>
      createMemorySystemCreateTool(undefined, SESSION).execute("test", {
        slug: "team-notes",
        title: "Team notes",
        audience: "internal",
        readme: "# Team notes\n\nWhat the team keeps.\n",
        workspace_path: path.join(scratch, "workspace"),
        connection_scope: "project",
        link_policy: "manage",
        seed_files: [{ name: "first", content: "The first note." }],
      }) as Promise<{ status?: string; error?: string; message?: string }>;

    level.fails = true;
    expect(await create()).toMatchObject({
      status: "error",
      error: "create_failed",
      message: "column index out of range",
    });
    const half = getMemorySystem("team-notes")!;
    expect(half.fold_project_id).toBeNull();
    expect(getProjectLink(projectId, "memory", half.memory_id)).toBeNull();

    level.fails = false;
    expect(await create()).toMatchObject({ status: "ok" });
    const whole = getMemorySystem("team-notes")!;
    expect(whole).toMatchObject({ memory_id: half.memory_id, fold_project_id: "fold-1" });
    expect(getProjectLink(projectId, "memory", whole.memory_id)?.access).toBe("manage");
    expect(fold.reindexed).toEqual(["fold-1"]);
    expect(fs.readFileSync(path.join(whole.system_root, "memory", "inbox", "first.md"), "utf8")).toContain(
      "first note",
    );
  });

  it("gets its index from attaching search again, when that is where it stopped", async () => {
    const root = path.join(scratch, "workspace", "memories", "own-notes");
    fs.mkdirSync(path.join(root, "system"), { recursive: true });
    fs.mkdirSync(path.join(root, "memory"), { recursive: true });
    for (const file of ["README.md", "READ.md", "WRITE.md", "memory/note.md"]) {
      fs.writeFileSync(path.join(root, file), "# Own notes\n");
    }
    fs.writeFileSync(
      path.join(root, "system", "access.json"),
      JSON.stringify({ audience: "internal", owners: [], agents: { "*": { r: true, w: false, s: false } } }),
    );
    registerMemorySystem({ slug: "own-notes", workspace_path: path.join(scratch, "workspace"), system_root: root });
    const attach = () =>
      createMemorySystemAttachFoldTool().execute("test", { slug: "own-notes" }) as Promise<{ status?: string }>;

    level.fails = true;
    expect(await attach()).toMatchObject({ status: "error" });
    // Bound to a project that was never indexed.
    expect(getMemorySystem("own-notes")?.fold_project_id).toBe("fold-1");
    expect(fold.reindexed).toEqual([]);

    level.fails = false;
    expect(await attach()).toMatchObject({ status: "ok" });
    expect(fold.reindexed).toEqual(["fold-1"]);
  });
});
