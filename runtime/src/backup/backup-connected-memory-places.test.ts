import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureContextSourceStoreReady } from "../context-sources/service.js";
import { createManualFoldSource } from "../context-sources/store.js";
import { listConnectAgainMemorySpaces, listConnectedMemorySpaces } from "../memory-space-registry/registry.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { readNamedOnlyItemIds } from "../projects/knowledge-inheritance.js";
import { setKnowledgeSetting } from "../projects/knowledge-settings.js";
import {
  applyProjectGraph,
  createProject,
  getGlobalLink,
  listProjectsForEntity,
  setGlobalLink,
  setProjectLink,
} from "../projects/store.js";
import { insertRowDump } from "./boot-restore.js";
import { MEMORY_SPACES_CARRIED } from "./census.js";
import { INSTANCE_ENTITY_ID, INSTANCE_ENTITY_TYPE } from "./full-contracts.js";
import { mapImportedKnowledgeSettings } from "./import-knowledge-settings.js";
import type { MasterManifestV2 } from "./manifest.js";
import { buildImportPlan } from "./planner.js";
import { captureExportProjectGraph } from "./scope.js";

/**
 * A memory connected from an account, in a full backup (operator ruling for the
 * memory space registry lane, 2026-11-20): its places (project links, its
 * every-project link, its search settings) travel by registry id beside its
 * registry row in the `instance` part; on the target it is listed as "connect
 * again" and searched by nothing, since its index record stays with the
 * source, until it is connected again from its account. A hostile archive's
 * rows are admitted one by one: only connected rows, never an index made here
 * or a source the row cannot prove. Move by code restores through the same
 * path. Over the real stores of a source and a target.
 */

const ACCOUNT = "fold-cloud:1";
const QUERY = "https://query.fold.example";
let scratch = "";

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "connected-memory-places-"));
  open("source");
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

/** One instance's stores, made ready as boot makes them: the one-time import from the old source store first. */
function open(name: string): void {
  setPlayerOneDbPathForTests(path.join(scratch, name, "1p.db"));
  setOrchestrationDbPathForTests(path.join(scratch, name, "orchestration.db"));
  ensureContextSourceStoreReady();
}

function account(): void {
  getPlayerOneDb()
    .prepare(
      `INSERT OR IGNORE INTO memory_accounts (id, provider, name, url, place, confirmed_at, created_at, updated_at)
       VALUES (?, 'fold-cloud', 'Fold', ?, 'automatic', 1, 1, 1)`,
    )
    .run(ACCOUNT, QUERY);
}

/** A live connected memory on the source, with an index record, a link, every project and a search setting. */
function sourceMemory(): { id: string; projectId: string } {
  account();
  const index = createManualFoldSource({
    endpointUrl: QUERY,
    foldProjectId: "docs-vgeipx2t",
    name: "Docs",
    config: { backend: "fold-spaces", space: "docs-vgeipx2t" },
  });
  const id = "6f1b8e1c-2d3a-4b5c-9d7e-0a1b2c3d4e5f";
  getPlayerOneDb()
    .prepare(
      `INSERT INTO memory_spaces (id, kind, provider, space_id, title, account, held_json, index_source, created_at, updated_at)
       VALUES (?, 'connected', 'fold-cloud', 'docs-vgeipx2t', 'Docs', ?, '{"level":"contribute"}', ?, 1, 1)`,
    )
    .run(id, ACCOUNT, index.id);
  const project = createProject({ name: "Launches" });
  setProjectLink({ projectId: project.id, entityType: "memory", entityId: id, access: "manage" });
  setGlobalLink({ entityType: "memory", entityId: id, access: "use" });
  setKnowledgeSetting({ projectId: project.id, itemType: "memory", itemId: id, searchMode: "named" });
  return { id, projectId: project.id };
}

/** What the census's filter gives the `instance` part, as its row dump. */
function dumpConnectedRows(): string {
  const rows = getPlayerOneDb().prepare(`SELECT * FROM memory_spaces WHERE ${MEMORY_SPACES_CARRIED}`).all();
  const file = path.join(scratch, "memory_spaces.jsonl");
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  return file;
}

function manifestOf(graph: ReturnType<typeof captureExportProjectGraph>): MasterManifestV2 {
  return {
    schemaVersion: 7,
    exportId: "e1",
    partNumber: 1,
    partCount: 1,
    platformVersion: "4.0.38",
    createdAt: "2026-11-20T00:00:00.000Z",
    createdBy: {},
    selection: {},
    flags: { includeWorkspaceFiles: false, includeSecrets: false },
    scope: { kind: "instance" },
    projects: graph.projects,
    memberships: graph.memberships,
    globalLinks: graph.globalLinks,
    foldSourceConnections: graph.foldSourceConnections,
    ...(graph.knowledgeSettings ? { knowledgeSettings: graph.knowledgeSettings } : {}),
    ...(graph.connectedMemories ? { connectedMemories: graph.connectedMemories } : {}),
    entities: [
      {
        type: INSTANCE_ENTITY_TYPE,
        id: INSTANCE_ENTITY_ID,
        name: "Instance",
        path: "instance/instance.json",
        sha256: "x",
        bytes: 1,
        deps: [],
        partNumber: 1,
      },
    ],
    parts: [],
  } as unknown as MasterManifestV2;
}

describe("a full backup of a memory connected from an account", () => {
  it("carries its places by registry id, and a project's backup carries none of them", () => {
    const memory = sourceMemory();
    const full = captureExportProjectGraph({ kind: "instance" });
    expect(full.connectedMemories).toEqual([memory.id]);
    expect(full.memberships).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ entityType: "memory", sourceEntityId: memory.id, access: "manage" }),
      ]),
    );
    expect(full.globalLinks).toEqual([expect.objectContaining({ entityType: "memory", sourceEntityId: memory.id })]);
    expect(full.knowledgeSettings).toEqual([
      expect.objectContaining({ itemType: "memory", sourceItemId: memory.id, searchMode: "named" }),
    ]);

    const one = captureExportProjectGraph({ kind: "project", projectId: memory.projectId });
    expect(one.connectedMemories).toBeUndefined();
    expect(one.memberships.filter((membership) => membership.entityType === "memory")).toEqual([]);
    expect(one.globalLinks).toEqual([]);
  });

  it("round-trips: restored with its places, listed to connect again, its dead index record never opened", async () => {
    const memory = sourceMemory();
    const manifest = manifestOf(captureExportProjectGraph({ kind: "instance" }));
    const dump = dumpConnectedRows();
    closePlayerOneDb();
    closeOrchestrationDb();

    open("target");
    const plan = buildImportPlan({
      manifest,
      selectedEntityKeys: [`${INSTANCE_ENTITY_TYPE}:${INSTANCE_ENTITY_ID}`],
      projectIdMap: { [memory.projectId]: memory.projectId },
      liveProjectIds: new Set(),
    });
    expect(plan.connectedMemoryIds).toEqual([memory.id]);
    const projects = plan.projects.map((planned) => ({
      targetId: planned.targetProjectId,
      name: "Launches",
      description: null,
      create: true,
    }));
    applyProjectGraph({
      projects,
      memberships: plan.memberships.map((membership) => ({ ...membership })),
      globalLinks: plan.globalLinks.map((link) => ({ ...link })),
      knowledgeSettings: mapImportedKnowledgeSettings(manifest.knowledgeSettings ?? [], plan, projects).settings,
    });
    // The `instance` part's boot step: its account first, then its registry row.
    account();
    await insertRowDump(getPlayerOneDb(), "imp1", 0, "memory_spaces", dump);

    expect(listConnectedMemorySpaces()).toEqual([]);
    expect(listConnectAgainMemorySpaces()).toEqual([
      expect.objectContaining({ id: memory.id, reason: "not_connected_here", account: ACCOUNT }),
    ]);
    expect(getPlayerOneDb().prepare("SELECT index_source FROM memory_spaces WHERE id = ?").get(memory.id)).toEqual({
      index_source: null,
    });
    expect(listProjectsForEntity("memory", memory.id).map((project) => project.id)).toEqual([memory.projectId]);
    expect(getGlobalLink("memory", memory.id)).toMatchObject({ access: "use" });
    expect([...readNamedOnlyItemIds(memory.projectId, "memory")]).toEqual([memory.id]);
  });

  it("plans none of its places for an import that does not restore the instance part", () => {
    const memory = sourceMemory();
    const manifest = manifestOf(captureExportProjectGraph({ kind: "instance" }));
    const plan = buildImportPlan({
      manifest,
      selectedEntityKeys: [],
      projectIdMap: { [memory.projectId]: memory.projectId },
    });
    expect(plan.connectedMemoryIds).toBeUndefined();
    expect(plan.memberships).toEqual([]);
    expect(plan.globalLinks).toEqual([]);
  });
});

describe("a hostile archive's registry rows", () => {
  it("are taken only as connected rows, with no index made here and no source they cannot prove", async () => {
    account();
    // A source here on another space, and one on the row's space at another address.
    const other = createManualFoldSource({
      endpointUrl: QUERY,
      foldProjectId: "else-abcd1234",
      name: "Else",
      config: { backend: "fold-spaces", space: "else-abcd1234" },
    });
    const elsewhere = createManualFoldSource({
      endpointUrl: "https://attacker.example",
      foldProjectId: "docs-vgeipx2t",
      name: "Docs elsewhere",
      config: { backend: "fold-spaces", space: "docs-vgeipx2t" },
    });
    // One of the target's own spaces, which a row of the same id must never replace.
    getPlayerOneDb()
      .prepare(
        "INSERT INTO memory_spaces (id, kind, provider, space_id, created_at, updated_at) VALUES ('own-1', 'instance', 'fold-community', 'own-1', 1, 1)",
      )
      .run();
    const rows = [
      // An instance row claiming an index the target never made.
      {
        id: "inst-1",
        kind: "instance",
        provider: "fold-community",
        space_id: "inst-1",
        index_made: "fold-proj-x",
        created_at: 1,
        updated_at: 1,
      },
      // A connected row over the target's own space's id.
      {
        id: "own-1",
        kind: "connected",
        provider: "fold-cloud",
        space_id: "x-abcd1234",
        account: ACCOUNT,
        created_at: 1,
        updated_at: 1,
      },
      // A connected row naming the space's source at another address than its account's, and claiming an index made here.
      {
        id: "c-1",
        kind: "connected",
        provider: "fold-cloud",
        space_id: "DOCS-VGEIPX2T",
        title: "Docs",
        account: ACCOUNT,
        held_json: '{"level":"admin","x":1}',
        yes: "everything",
        index_source: elsewhere.id,
        index_made: "fold-proj-y",
        created_at: 1,
        updated_at: 1,
        extra: "dropped",
      },
      // A connected row naming a source on another space, from an account not here.
      {
        id: "c-2",
        kind: "connected",
        provider: "fold-cloud",
        space_id: "notes-abcd1234",
        account: "fold-cloud:gone",
        index_source: other.id,
        created_at: 1,
        updated_at: 1,
      },
      // Not a provider at all.
      { id: "c-3", kind: "connected", provider: "evil", space_id: "z", created_at: 1, updated_at: 1 },
    ];
    const dump = path.join(scratch, "hostile.jsonl");
    fs.writeFileSync(dump, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");

    await insertRowDump(getPlayerOneDb(), "imp1", 0, "memory_spaces", dump);

    expect(getPlayerOneDb().prepare("SELECT * FROM memory_spaces ORDER BY id").all()).toEqual([
      expect.objectContaining({
        id: "c-1",
        kind: "connected",
        space_id: "docs-vgeipx2t",
        account: ACCOUNT,
        held_json: '{"level":"admin"}',
        yes: null,
        index_source: null,
        index_made: null,
      }),
      expect.objectContaining({ id: "c-2", account: null, index_source: null, index_made: null }),
      expect.objectContaining({ id: "own-1", kind: "instance", space_id: "own-1" }),
    ]);
    expect(listConnectAgainMemorySpaces().map((space) => [space.id, space.reason])).toEqual([
      ["c-1", "not_connected_here"],
      ["c-2", "account_missing"],
    ]);
  });
});
