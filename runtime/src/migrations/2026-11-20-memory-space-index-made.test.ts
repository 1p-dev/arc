import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { upsertFoldSource } from "../context-sources/store.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { registerMemorySystem } from "../knowledge/memory-systems.js";
import { memorySpaceIndexMadeHere } from "../memory-space-registry/index-made.js";
import { readStoredMemorySpace } from "../memory-space-registry/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import {
  MEMORY_SPACE_INDEX_MADE_EVENT,
  MEMORY_SPACE_INDEX_MADE_ID,
  MEMORY_SPACE_INDEX_MADE_SKIPPED_EVENT,
  migration,
} from "./2026-11-20-memory-space-index-made.js";
import { PLAYER_ONE_MIGRATIONS, runPlayerOneMigrations } from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

/**
 * The one-time pass that says which index each Memory Space older than the
 * registry made (private-repo memory-space-providers section 10). Only a
 * bound project whose root, as Fold gave it, is the Space's own indexed root
 * counts as made here; a project that carries the very slug the instance gives
 * one it makes, over any other root, is someone else's. Driven through the
 * common runner, as boot drives it, over the real stores.
 */

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
const ENDPOINT = "http://fold.test.invalid:3030";
let scratch = "";
let lines: string[] = [];
const log: PlayerOneMigrationLogger = { info: (line) => lines.push(line), warn: (line) => lines.push(`warn: ${line}`) };

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "memory-space-index-made-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  setOrchestrationDbPathForTests(path.join(scratch, "orchestration.db"));
  claimGatewayProcessOwnership();
  lines = [];
});

afterEach(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

/** A Space older than the registry: a row in orchestration.db, bound to a project, with no registry row yet. */
function olderSpace(
  slug: string,
  binding: { project: string; projectId: string },
): { memoryId: string; indexed: string } {
  const root = path.join(scratch, "ws", "memories", slug);
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      `INSERT INTO memory_systems (slug, workspace_path, system_root, access_json, fold_project, fold_project_id,
         created_at, updated_at, space_kind)
       VALUES (?, ?, ?, '{"audience":"internal","owners":[],"agents":{}}', ?, ?, ?, ?, 'shared')`,
    )
    .run(slug, path.join(scratch, "ws"), root, binding.project, binding.projectId, now, now);
  const { memory_id } = getOrchestrationDb()
    .prepare("SELECT memory_id FROM memory_systems WHERE slug = ?")
    .get(slug) as { memory_id: string };
  return { memoryId: memory_id, indexed: path.join(root, "memory") };
}

/** What discovery wrote when the endpoint listed the project, as `syncSources` writes it. */
function discovered(projectId: string, slug: string, rootPath: string): void {
  upsertFoldSource({
    id: `fold:${slug}`,
    name: slug,
    config: { slug, projectId, provider: "local", rootPath, url: ENDPOINT, tokenVar: "FOLD_TOKEN" },
  });
}

function boot() {
  return runPlayerOneMigrations({ migrations: [migration], log });
}

describe("the one-time pass that says which index each older Memory Space made", () => {
  it("is registered with the common runner, which every install runs at boot", () => {
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(MEMORY_SPACE_INDEX_MADE_ID);
  });

  it("counts a bound project as made here only when its root is the Space's own indexed root", () => {
    const own = olderSpace("team-notes", { project: "team-notes", projectId: "11111111-1111-4111-8111-111111111111" });
    discovered("11111111-1111-4111-8111-111111111111", "team-notes", own.indexed);

    expect(boot().results).toMatchObject([{ id: MEMORY_SPACE_INDEX_MADE_ID, outcome: "ran", verified: true }]);
    expect(readStoredMemorySpace(own.memoryId)?.indexMade).toBe("11111111-1111-4111-8111-111111111111");
    expect(lines.join("\n")).toContain(`evt=${MEMORY_SPACE_INDEX_MADE_EVENT} recorded=1`);
  });

  it("never counts a project that carries the instance's own slug for the Space over any other root", () => {
    // The slug the instance would give the index it makes for this Space, on
    // someone else's project: the first rule counted it as made and a delete
    // of the Space took it.
    const bound = olderSpace("team-notes", {
      project: "team-notes-mem",
      projectId: "22222222-2222-4222-8222-222222222222",
    });
    discovered("22222222-2222-4222-8222-222222222222", "team-notes-mem", path.join(scratch, "elsewhere", "corpus"));

    boot();
    expect(readStoredMemorySpace(bound.memoryId)?.indexMade ?? null).toBeNull();
    expect(
      memorySpaceIndexMadeHere({
        slug: "team-notes",
        fold_project: "team-notes-mem",
        fold_project_id: "22222222-2222-4222-8222-222222222222",
      }),
    ).toBe(false);
  });

  it("skips one Space whose endpoint is not a URL as made nowhere, says so once, and decides every other", () => {
    const own = olderSpace("team-notes", { project: "team-notes", projectId: "55555555-5555-4555-8555-555555555555" });
    discovered("55555555-5555-4555-8555-555555555555", "team-notes", own.indexed);
    const bad = olderSpace("odd-notes", { project: "odd-notes", projectId: "66666666-6666-4666-8666-666666666666" });
    getOrchestrationDb()
      .prepare("UPDATE memory_systems SET fold_endpoint_url = ? WHERE memory_id = ?")
      .run("not a url at all", bad.memoryId);

    expect(boot().results).toMatchObject([{ id: MEMORY_SPACE_INDEX_MADE_ID, outcome: "ran", verified: true }]);
    expect(readStoredMemorySpace(own.memoryId)?.indexMade).toBe("55555555-5555-4555-8555-555555555555");
    expect(readStoredMemorySpace(bad.memoryId)?.indexMade ?? null).toBeNull();
    const skipped = lines.filter((line) => line.includes(`evt=${MEMORY_SPACE_INDEX_MADE_SKIPPED_EVENT}`));
    expect(skipped).toEqual([expect.stringContaining(`memory=${bad.memoryId}`)]);
    expect(skipped[0]).not.toContain("not a url at all");
  });

  it("fails closed where discovery recorded no root for the project", () => {
    const unknown = olderSpace("team-notes", {
      project: "team-notes",
      projectId: "33333333-3333-4333-8333-333333333333",
    });
    boot();
    expect(readStoredMemorySpace(unknown.memoryId)?.indexMade ?? null).toBeNull();
  });

  it("runs once: a later register of the same binding, with its root on record, records nothing", () => {
    expect(boot().results).toMatchObject([{ outcome: "adopted" }]);
    // A Space registered after the pass, bound to a project over its own root
    // that it did not make (memory_systems.set_fold_project): adopted, never made.
    const root = path.join(scratch, "ws", "memories", "late-notes");
    fs.mkdirSync(path.join(root, "system"), { recursive: true });
    for (const file of ["README.md", "READ.md", "WRITE.md"]) {
      fs.writeFileSync(path.join(root, file), "# Late notes\n");
    }
    fs.writeFileSync(
      path.join(root, "system", "access.json"),
      JSON.stringify({ audience: "internal", owners: [], agents: { "*": { r: true, w: true, s: true } } }),
    );
    discovered("44444444-4444-4444-8444-444444444444", "late-notes", path.join(root, "memory"));
    const row = registerMemorySystem({
      slug: "late-notes",
      workspace_path: path.join(scratch, "ws"),
      system_root: root,
      fold_project: "late-notes",
      fold_project_id: "44444444-4444-4444-8444-444444444444",
    });
    registerMemorySystem({ slug: "late-notes", workspace_path: path.join(scratch, "ws"), system_root: root });

    expect(boot().results).toMatchObject([{ outcome: "already-marked" }]);
    expect(readStoredMemorySpace(row.memory_id)?.indexMade ?? null).toBeNull();
  });
});
