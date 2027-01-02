import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { upsertSource } from "../../context-sources/service.js";
import { newMemorySpaceWriteContract } from "../../knowledge/memory-system-scaffold.js";
import { setProjectMemoryAccess } from "../../memory-space-registry/attach.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { createProject, setSystemAgentIds } from "../../projects/store.js";
import { workspaceCreate } from "../../workspaces/manager.js";
import { createSaveMemoryTool } from "./save-memory.js";

/**
 * `save_memory({})` (Frank, 2026-11-20: no wasted calls or tokens): each
 * writable space with its ref and its one description, and how to save said
 * once for them all, so an agent that must choose picks and writes with no
 * second call. A space's full guide is pointed to only where its WRITE.md has
 * rules of its own, and a
 * ref the answer gave is taken back as `target_slug`. The full guide names the
 * space by its ref too, and says its notes are found by search only when the
 * space has a search index here.
 */

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "save-memory-shape-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", join(directory, "state"));
  vi.stubEnv("WORKSPACE_BASE_PATH", join(directory, "workspaces"));
  vi.stubEnv("PLAYER_ONE_PUBLIC_URL", "https://arc.example.com");
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

async function sharedSpace(
  slug: string,
  projectId: string,
  summary: string,
  write: string,
  fold?: { project: string; projectId: string },
): Promise<string> {
  const workspacePath = join(directory, `${slug}-container`);
  const systemRoot = join(workspacePath, slug);
  mkdirSync(join(systemRoot, "memory", "inbox"), { recursive: true });
  mkdirSync(join(systemRoot, "memory", "library"), { recursive: true });
  writeFileSync(join(systemRoot, "READ.md"), `# ${slug}\n`, "utf8");
  writeFileSync(join(systemRoot, "WRITE.md"), write, "utf8");
  await workspaceCreate({ name: `${slug} container`, localPath: workspacePath, projectIds: [projectId] });
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      `INSERT INTO memory_systems (
         slug, workspace_path, system_root, audience, purpose, summary, categories, access_json,
         fold_project, fold_project_id, is_legacy_engram, created_at, updated_at, space_kind, owner_agent_id
       ) VALUES (?, ?, ?, 'internal', NULL, ?, '[]', ?, ?, ?, 0, ?, ?, 'shared', NULL)`,
    )
    .run(
      slug,
      workspacePath,
      systemRoot,
      summary,
      JSON.stringify({ audience: "internal", owners: [], agents: { "*": { r: false, w: false, s: false } } }),
      fold?.project ?? null,
      fold?.projectId ?? null,
      now,
      now,
    );
  if (fold) {
    upsertSource({
      id: `fold:${fold.project}`,
      type: "fold",
      name: fold.project,
      config: { slug: fold.project, projectId: fold.projectId },
    });
  }
  setProjectMemoryAccess({ projectId, memoryId: slug, linkPolicy: "manage" });
  const row = getOrchestrationDb().prepare("SELECT memory_id FROM memory_systems WHERE slug = ?").get(slug) as {
    memory_id: string;
  };
  return row.memory_id;
}

async function save(projectId: string, params: Record<string, unknown>): Promise<unknown> {
  return await createSaveMemoryTool(undefined, { agentId: "worker-a", projectId }).execute("save", params);
}

describe("save_memory({}) gives each writable space its ref and description, and how to save once", () => {
  it("lists each location with its ref and its one description, and the guarded target once for them all", async () => {
    const project = createProject({ name: "Acme" });
    const pricing = await sharedSpace(
      "pricing",
      project.id,
      "Pricing decisions and seat plans.",
      newMemorySpaceWriteContract(),
    );
    const ops = await sharedSpace(
      "ops",
      project.id,
      "The operations runbook.",
      "# Ops rules\n\nOne note per incident, named for the service.\n",
    );

    const answer = await save(project.id, {});
    expect(typeof answer).toBe("string");
    const text = String(answer);

    expect(text).toContain(`\`pricing\` arc://arc.example.com/${pricing} (system: instance)`);
    expect(text).toContain(`\`ops\` arc://arc.example.com/${ops} (system: instance)`);
    expect(text).toContain("Pricing decisions and seat plans.");
    expect(
      text.split('workspace_write_file({"memorySpace":"<slug>","path":"memory/inbox/YYYY-MM-DD-short-slug.md"})'),
    ).toHaveLength(2);
    // When to use them is one heading, not a line on each.
    expect(text.split("This project's memory: what holds for this project")).toHaveLength(2);
    // Only the space whose WRITE.md has rules of its own sends the agent to its guide, by the step the system gives.
    const pricingBlock = text.slice(
      text.indexOf("`pricing`"),
      text.indexOf("`ops`") > text.indexOf("`pricing`") ? text.indexOf("`ops`") : undefined,
    );
    expect(pricingBlock).not.toContain("Own writing rules");
    expect(text).toMatch(/The operations runbook\.\n {3}Own writing rules\./);
    expect(text).toContain('save_memory({ target_slug: "<slug>" })');
    expect(text).not.toContain("For one space's own guide");
  });

  // Frank, 2026-11-20: a ref alone tells no space from another.
  it("names each location by its title beside its slug and ref, where the title says more than the slug", async () => {
    const project = createProject({ name: "Acme" });
    const pricing = await sharedSpace("pricing", project.id, "Pricing decisions.", newMemorySpaceWriteContract());
    const ops = await sharedSpace("ops", project.id, "The runbook.", newMemorySpaceWriteContract());
    getOrchestrationDb().prepare("UPDATE memory_systems SET title = 'Pricing and plans' WHERE slug = 'pricing'").run();

    const text = String(await save(project.id, {}));

    expect(text).toContain(`. Pricing and plans: \`pricing\` arc://arc.example.com/${pricing} (system: instance)`);
    // A space whose title is its slug is named as before.
    expect(text).toMatch(new RegExp(`\\d\\. \`ops\` arc://arc\\.example\\.com/${ops} \\(system: instance\\)`));
  });

  it("takes a space's ref back as target_slug and returns that space's full guide, headed by its ref", async () => {
    const project = createProject({ name: "Acme" });
    const pricing = await sharedSpace("pricing", project.id, "Pricing decisions.", newMemorySpaceWriteContract());
    await sharedSpace("ops", project.id, "The runbook.", newMemorySpaceWriteContract());

    const guide = await save(project.id, { target_slug: `arc://arc.example.com/${pricing}` });
    expect(String(guide)).toContain(`# Memory System: \`arc://arc.example.com/${pricing}\``);
  });
});

// Frank, 2026-11-20 (a live check on an instance with no Fold): every output
// names a space by its ref, and a guide says notes are indexed only where the
// space has a search index.
describe("save_memory's full guide for the one writable space", () => {
  it("is headed by the space's ref, not its slug", async () => {
    const project = createProject({ name: "Acme" });
    const notes = await sharedSpace("main-mem", project.id, "The project's notes.", newMemorySpaceWriteContract());

    const guide = String(await save(project.id, {}));

    expect(guide).toContain(`# Memory System: \`arc://arc.example.com/${notes}\``);
    expect(guide).not.toContain("# Memory System: `main-mem`");
  });

  it("says a space with no search index is not searchable yet, with the step that attaches one", async () => {
    vi.stubEnv("FOLD_URL", "https://fold.invalid");
    const project = createProject({ name: "Acme" });
    await sharedSpace("main-mem", project.id, "The project's notes.", newMemorySpaceWriteContract());

    const guide = String(await save(project.id, {}));

    expect(guide).not.toContain("Fold-indexed zone");
    expect(guide).not.toContain("is indexed for semantic search");
    expect(guide).toContain("**Not searchable yet**: this Space has no search index here");
    expect(guide).toContain("Then everything under `memory/` is indexed.");
    expect(guide).toContain('memory_system_attach_fold slug="main-mem"');
    expect(guide).not.toContain("**Root**");
    expect(guide).not.toContain(directory);
  });

  // On an instance with no Fold, memory_system_attach_fold refuses with
  // fold_not_configured, so the step that works is the Memories page.
  it("on an instance with no Fold, names the Memories page as the step, and says why the tool will not do", async () => {
    vi.stubEnv("FOLD_URL", "");
    const project = createProject({ name: "Acme" });
    await sharedSpace("main-mem", project.id, "The project's notes.", newMemorySpaceWriteContract());

    const guide = String(await save(project.id, {}));

    expect(guide).toContain(
      "until one is attached: attach one on its Memories page (Connect search); memory_system_attach_fold cannot, since this instance has no Fold of its own (fold_not_configured).",
    );
    expect(guide).not.toContain('memory_system_attach_fold slug="main-mem"');
  });

  it("names the indexed zone when the space has a search index here", async () => {
    const project = createProject({ name: "Acme" });
    await sharedSpace("main-mem", project.id, "The project's notes.", newMemorySpaceWriteContract(), {
      project: "main-mem",
      projectId: "0b6f0c1e-5d52-4f7a-9d1c-1f1f5a0e7a11",
    });

    const guide = String(await save(project.id, {}));

    expect(guide).toContain("- **Fold-indexed zone**: everything under `memory/` is indexed for semantic search.");
    expect(guide).not.toContain("Not searchable yet");
    expect(guide).not.toContain("**Root**");
    expect(guide).not.toContain(directory);
  });

  it("omits the host disk path for a legacy Space as well", async () => {
    const project = createProject({ name: "Acme" });
    await sharedSpace("legacy-mem", project.id, "Older notes.", newMemorySpaceWriteContract(), {
      project: "legacy-mem",
      projectId: "0b6f0c1e-5d52-4f7a-9d1c-1f1f5a0e7a12",
    });
    mkdirSync(join(directory, "legacy-mem-container", "legacy-mem", "inbox"), { recursive: true });
    getOrchestrationDb().prepare("UPDATE memory_systems SET is_legacy_engram = 1 WHERE slug = 'legacy-mem'").run();

    const guide = String(await save(project.id, {}));

    expect(guide).toContain("- **Fold-indexed zone**: this legacy Space's whole root is indexed for semantic search.");
    expect(guide).not.toContain("**Root**");
    expect(guide).not.toContain(directory);
  });
});
