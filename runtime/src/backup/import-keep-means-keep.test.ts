/**
 * Importing chosen items with "Keep what's here" changes nothing that is here,
 * also when the backup has the same thing under another id: a contact list or a
 * flow provider of the same name, a flow that was never built, and the
 * workspace of an agent people made. Such an item is shown as already here, so
 * "Overwrite with the backup" can be chosen for it, and is then written in
 * place. Real archives, stores and folders, in a temporary directory.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAgentToolConfig,
  loadToolConfigCache,
  setAgentToolConfig,
} from "../agents/tools/registry/agent-tool-config.js";
import { agentDeletionTombstonePath, agentFilePath } from "../config/agent-files.js";
import { listFlows, resetFlowListingCacheForTests } from "../flowdown/list.js";
import {
  addChannel,
  createContact,
  createContactList,
  getContactList,
  listAllContacts,
  updateContactList,
} from "../flowdown/runtime/contacts.js";
import { makeProviderId } from "../flowdown/store/provider-manifest.js";
import { discoverFlowProviders, getFlowProvider, setFlowProviderState } from "../flowdown/store/provider-registry.js";
import { registerMemorySystem } from "../knowledge/memory-systems.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
  sqlParams,
} from "../player-one-db/orchestration-store.js";
import { getProjectLink } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { resolveUserPath } from "../utils.js";
import { VERSION } from "../version.js";
import { ensureAgentWorkspaces } from "../workspaces/manager.js";
import { agentFoldersHere, agentHereCheck } from "./agent-here.js";
import type { CollisionResolution } from "./apply-types.js";
import { planImport } from "./import-plan.js";
import { applyImport, type ApplyImportOptions, previewImport } from "./import-run.js";
import { createImportRecord, importStagingDir, onPartUploaded } from "./import-staging.js";
import type { ImportDiff, ImportResolution } from "./import-types.js";
import { readPlayerOneAgents } from "./pack-entities.js";
import { flowArchiveSegment } from "./pack.js";
import type { ImportPlan } from "./planner.js";
import { ZipPartWriter } from "./zip-stream.js";

const NOW = "2026-12-24T09:00:00.000Z";
const EARLIER = "2026-01-01T09:00:00.000Z";
const sha = (content: string) => createHash("sha256").update(content).digest("hex");

let tmp: string;

function registerAgents(agents: Array<{ id: string; workspace?: string }>, defaults?: { workspace: string }): void {
  writeFileSync(
    join(tmp, "state", "1p.json"),
    JSON.stringify({ agents: { ...(defaults ? { defaults } : {}), list: agents } }),
  );
}

const folderOf = (workspaceId: string) => join(tmp, "work", workspaceId);

function addWorkspace(
  id: string,
  options: { agentId?: string; createdAt?: string; files?: Record<string, string> } = {},
): void {
  mkdirSync(folderOf(id), { recursive: true });
  for (const [name, content] of Object.entries(options.files ?? {})) {
    mkdirSync(dirname(join(folderOf(id), name)), { recursive: true });
    writeFileSync(join(folderOf(id), name), content);
  }
  getOrchestrationDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, localPath, isDefault, agentId, kind, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    )
    .run(
      ...sqlParams(
        id,
        id,
        id,
        folderOf(id),
        options.agentId ?? null,
        options.agentId ? "agent" : "workspace",
        options.createdAt ?? NOW,
        NOW,
      ),
    );
}

function addProvider(id: string, workspaceId: string, name: string, description = "ours"): void {
  getOrchestrationDb()
    .prepare(
      `INSERT INTO flow_providers (id, workspaceId, name, description, path, kind, manifestHash, manifestJson, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, 'webhook', 'h', '{}', ?, ?)`,
    )
    .run(...sqlParams(id, workspaceId, name, description, join(folderOf(workspaceId), "PROVIDER.md"), NOW, NOW));
}

/** Registers a Memory Space here, in a folder of a workspace; "" is the workspace itself. */
function addMemorySpace(slug: string, workspaceId: string, root: string): void {
  const folder = join(folderOf(workspaceId), root);
  const files = {
    "README.md": "# Our notes\n\n## Summary\nOurs.\n",
    "READ.md": "Read.\n",
    "WRITE.md": "Write.\n",
    "system/access.json": JSON.stringify({
      audience: "internal",
      owners: ["main"],
      agents: { "*": { r: false, w: false, s: false } },
    }),
  };
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), content);
  }
  registerMemorySystem({
    slug,
    workspace_path: folderOf(workspaceId),
    system_root: folder,
    fold_project: null,
    fold_project_id: null,
    fold_endpoint_url: null,
    fold_token_var: null,
  });
}

/** A backup made on another installation, written item by item. */
class Backup {
  readonly files: Array<[string, string]> = [];
  readonly entities: Array<Record<string, unknown>> = [];
  readonly memberships: Array<Record<string, unknown>> = [];

  private add(type: string, id: string, name: string, path: string, content: unknown, deps: string[] = []): this {
    const text = JSON.stringify(content);
    this.files.push([path, text]);
    this.entities.push({ type, id, name, path, sha256: sha(text), bytes: text.length, deps, partNumber: 1 });
    return this;
  }

  private link(entityType: string, sourceEntityId: string): this {
    this.memberships.push({ sourceProjectId: DEFAULT_PROJECT_ID, entityType, sourceEntityId, access: "manage" });
    return this;
  }

  workspace(
    id: string,
    options: {
      agentId?: string;
      createdAt?: string;
      slug?: string;
      description?: string | null;
      files?: Record<string, string>;
    } = {},
  ): this {
    for (const [name, content] of Object.entries(options.files ?? {})) {
      this.files.push([`workspaces/${id}/files/${name}`, content]);
    }
    return this.add(
      "workspace",
      id,
      id,
      `workspaces/${id}/metadata.json`,
      workspaceRow(id, options),
      options.agentId ? [`agent:${options.agentId}`] : [],
    );
  }

  agent(id: string, workspaceId: string, files: Record<string, string>): this {
    this.files.push([`agents/${id}/workspace-row.json`, JSON.stringify(workspaceRow(workspaceId, { agentId: id }))]);
    for (const [name, content] of Object.entries(files)) {
      this.files.push([`agents/${id}/workspace/${name}`, content]);
    }
    return this.add("agent", id, id, `agents/${id}/config.json`, { id, name: `${id} of the backup` });
  }

  list(id: string, name: string, people: string[]): this {
    const contacts = people.map((person) => ({
      id: `contact_${person}`,
      listId: id,
      displayName: person,
      kind: "external",
      isPrimary: 0,
      createdAt: NOW,
      updatedAt: NOW,
    }));
    const channels = people.map((person) => ({
      id: `channel_${person}`,
      contactId: `contact_${person}`,
      listId: id,
      channel: "email",
      account: null,
      address: `${person.toLowerCase()}@example.com`,
      urgencies: "[]",
      priority: 0,
      verified: 0,
      createdAt: NOW,
      updatedAt: NOW,
    }));
    this.add("contactList", id, name, `contactLists/${flowArchiveSegment(id)}/bundle.json`, {
      list: { id, name, description: "the backup's", createdAt: NOW, updatedAt: NOW },
      contacts,
      channels,
      pictures: [],
    });
    return this.link("contact_list", id);
  }

  provider(id: string, workspaceId: string, name: string): this {
    return this.add(
      "flowProvider",
      id,
      name,
      `flowProviders/${id}.json`,
      {
        id,
        workspaceId,
        name,
        description: "the backup's",
        path: `trigger-providers/${name}/PROVIDER.md`,
        kind: "webhook",
        state: "active",
        manifestHash: "x",
        manifestJson: "{}",
        artifactJson: null,
        createdAt: NOW,
        updatedAt: NOW,
        managedBy: "compiled-artifact",
      },
      [`workspace:${workspaceId}`],
    );
  }

  flow(
    workspaceId: string,
    name: string,
    files: Record<string, string> = {},
    folder = name,
    more: Record<string, unknown> = {},
  ): this {
    const id = `${workspaceId}::${name}`;
    for (const [file, content] of Object.entries({ "FLOW.md": flowText(name, "the backup's"), ...files })) {
      this.files.push([`flows/${flowArchiveSegment(id)}/source/${file}`, content]);
    }
    return this.add(
      "flow",
      id,
      name,
      `flows/${flowArchiveSegment(id)}/flow.json`,
      { workspaceId, flowName: name, flowPathRel: `flows/${folder}/FLOW.md`, flowDirRel: `flows/${folder}`, ...more },
      [`workspace:${workspaceId}`],
    );
  }

  /** Marks a flow as built, as far as the review reads it. */
  built(workspaceId: string, name: string): this {
    this.files.push([`flows/${flowArchiveSegment(`${workspaceId}::${name}`)}/build.json`, "{}"]);
    return this;
  }

  memorySpace(slug: string, workspaceId: string, root: string, ownerAgentId?: string): this {
    this.files.push([`memorySystems/${flowArchiveSegment(slug)}/files/README.md`, "# the backup's\n"]);
    return this.add(
      "memorySystem",
      slug,
      slug,
      `memorySystems/${flowArchiveSegment(slug)}/metadata.json`,
      {
        slug,
        workspaceId,
        rootRelativeToWorkspace: root,
        isLegacyEngram: false,
        ...(ownerAgentId ? { spaceKind: "agent", ownerAgentId } : {}),
      },
      [`workspace:${workspaceId}`],
    );
  }
}

function workspaceRow(
  id: string,
  options: { agentId?: string; createdAt?: string; slug?: string; description?: string | null },
): Record<string, unknown> {
  return {
    id,
    slug: options.slug ?? id,
    name: `${id} of the backup`,
    description: options.description ?? null,
    isDefault: 0,
    agentId: options.agentId ?? null,
    kind: options.agentId ? "agent" : "workspace",
    createdAt: options.createdAt ?? NOW,
    updatedAt: NOW,
  };
}

const flowText = (name: string, whose: string) =>
  `# Flow: ${name}\n\n> ${whose}\n\n## Steps\n\n### Greet\n\nSay hello.\n`;

type Reviewed = { importId: string; diff: ImportDiff; plan: ImportPlan; resolution: ImportResolution };

async function review(
  backup: Backup,
  rule: CollisionResolution,
  overrides: Partial<ImportResolution> = {},
): Promise<Reviewed> {
  const importId = createImportRecord("operator").id;
  const writer = new ZipPartWriter({ outDir: importStagingDir(importId), exportId: "expkeep" });
  for (const [name, content] of backup.files) {
    await writer.append(name, content);
  }
  await writer.append(
    "manifest.json",
    JSON.stringify({
      schemaVersion: 7,
      exportId: "expkeep",
      partNumber: 1,
      partCount: 1,
      platformVersion: VERSION,
      createdAt: NOW,
      createdBy: {},
      selection: {},
      flags: { includeDependencies: true, includeWorkspaceFiles: true, includeSecrets: false },
      scope: { kind: "allProjects" },
      projects: [
        {
          sourceId: DEFAULT_PROJECT_ID,
          name: "Default Project",
          description: null,
          isDefault: true,
          defaultWorkspaceSourceId: null,
        },
      ],
      memberships: backup.memberships,
      globalLinks: [],
      foldSourceConnections: [],
      entities: backup.entities,
      parts: [],
      summary: {
        sourceRuntimeVersion: VERSION,
        sourceInstanceLabel: null,
        counts: {},
        restoredBytes: 0,
        hasInstanceEntity: false,
        includesSecrets: false,
        encrypted: false,
      },
    }),
  );
  const [part] = await writer.close();
  await onPartUploaded(importId, part.path, part.filename);
  const diff = await previewImport(importId);
  const resolution: ImportResolution = {
    perEntity: Object.fromEntries(diff.entities.map((item) => [`${item.type}:${item.id}`, rule])),
    missingDeps: "abort",
    ...overrides,
  };
  return { importId, diff, plan: planImport(importId, resolution)!, resolution };
}

async function apply({ importId, plan, resolution }: Reviewed, options: ApplyImportOptions = {}): Promise<void> {
  await applyImport(importId, { ...resolution, expectedPlan: plan }, options);
}

/** Fails the import once everything was written. */
function failsAtTheEnd(items: number): ApplyImportOptions {
  return {
    onProgress: (done) => {
      if (done === items) {
        throw new Error("a later step failed");
      }
    },
  };
}

const actionOf = ({ diff }: Reviewed, key: string) =>
  diff.entities.find((item) => `${item.type}:${item.id}` === key)?.action;
const plannedOf = ({ plan }: Reviewed, key: string) => {
  const planned = plan.entities.find((item) => item.sourceKey === key);
  return planned && { operation: planned.operation, targetId: planned.targetId };
};
/** Where the plan writes an item, by its real path; the folder is there once the import has run. */
const realFolderOf = ({ plan }: Reviewed, key: string) =>
  realpathSync(String(plan.entities.find((item) => item.sourceKey === key)?.folder));
const peopleIn = (listId: string) =>
  listAllContacts({ listId })
    .map((contact) => contact.displayName)
    .toSorted();
const rows = (sql: string) => getOrchestrationDb().prepare(sql).all() as Array<Record<string, unknown>>;
const workspaceRows = () => rows("SELECT id, agentId, kind, localPath FROM workspaces ORDER BY id");
const read = (...path: string[]) => readFileSync(join(...path), "utf-8");

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "keep-means-keep-"));
  mkdirSync(join(tmp, "state"), { recursive: true });
  vi.stubEnv("PLAYER_ONE_STATE_DIR", join(tmp, "state"));
  vi.stubEnv("PLAYER_ONE_HOME", join(tmp, "home"));
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", join(tmp, "state", "1p.json"));
  vi.stubEnv("PLAYER_ONE_DISABLE_CONFIG_CACHE", "1");
  vi.stubEnv("WORKSPACE_BASE_PATH", join(tmp, "new-workspaces"));
  setOrchestrationDbPathForTests(join(tmp, "data", "orchestration.db"));
  setPlayerOneDbPathForTests(join(tmp, "data", "1p.db"));
  resetFlowListingCacheForTests();
  registerAgents([]);
});

afterEach(() => {
  resetFlowListingCacheForTests();
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

describe("a contact list of the same name under another id", () => {
  beforeEach(() => {
    createContactList({ id: "clist_ours", name: "Event guests", description: "ours" });
    for (const name of ["Ana", "Ben"]) {
      const contact = createContact({ listId: "clist_ours", displayName: name, kind: "external" });
      addChannel({ contactId: contact.id, channel: "email", address: `${name.toLowerCase()}@example.com` });
    }
  });
  const backup = () => new Backup().list("clist_theirs", "Event guests", ["Ana", "Cleo"]);

  it("is shown as already here, and Keep leaves it and its contacts alone", async () => {
    const before = rows("SELECT * FROM contacts ORDER BY id");
    const reviewed = await review(backup(), "skip");
    expect(actionOf(reviewed, "contactList:clist_theirs")).toBe("collision");
    expect(plannedOf(reviewed, "contactList:clist_theirs")).toEqual({ operation: "keep", targetId: "clist_ours" });

    await apply(reviewed);

    expect(getContactList("clist_ours")).toMatchObject({ name: "Event guests", description: "ours" });
    expect(getContactList("clist_theirs")).toBeNull();
    expect(rows("SELECT * FROM contacts ORDER BY id")).toEqual(before);
  });

  it("Overwrite replaces its contents and keeps its id, with the backup's project link on it", async () => {
    const reviewed = await review(backup(), "overwrite");
    await apply(reviewed);

    expect(rows("SELECT id, name FROM contact_lists WHERE name = 'Event guests'")).toEqual([
      { id: "clist_ours", name: "Event guests" },
    ]);
    expect(peopleIn("clist_ours")).toEqual(["Ana", "Cleo"]);
    expect(rows("SELECT DISTINCT listId FROM contact_channels")).toEqual([{ listId: "clist_ours" }]);
    expect(rows("SELECT id FROM contacts WHERE listId NOT IN (SELECT id FROM contact_lists)")).toEqual([]);
    expect(getProjectLink(DEFAULT_PROJECT_ID, "contact_list", "clist_ours")?.access).toBe("manage");
    expect(getProjectLink(DEFAULT_PROJECT_ID, "contact_list", "clist_theirs")).toBeNull();
  });

  it("an overwrite by id takes no other list's name", async () => {
    createContactList({ id: "clist_theirs", name: "Renamed since" });
    const reviewed = await review(backup(), "overwrite");
    expect(plannedOf(reviewed, "contactList:clist_theirs")).toEqual({
      operation: "overwrite",
      targetId: "clist_theirs",
    });

    await apply(reviewed);

    expect(getContactList("clist_ours")?.name).toBe("Event guests");
    expect(peopleIn("clist_ours")).toEqual(["Ana", "Ben"]);
    expect(getContactList("clist_theirs")?.name).toMatch(/^Event guests \([0-9a-f]{6}\)$/);
    expect(peopleIn("clist_theirs")).toEqual(["Ana", "Cleo"]);
  });

  it("two lists whose names were swapped since both get the backup's names", async () => {
    createContactList({ id: "clist_second", name: "Staff" });
    const swapped = new Backup().list("clist_ours", "Staff", ["Dan"]).list("clist_second", "Event guests", ["Eve"]);
    await apply(await review(swapped, "overwrite"));

    expect(getContactList("clist_ours")?.name).toBe("Staff");
    expect(getContactList("clist_second")?.name).toBe("Event guests");
    expect([peopleIn("clist_ours"), peopleIn("clist_second")]).toEqual([["Dan"], ["Eve"]]);
  });

  it("a list named like the Main list comes in beside it, and the Main list stays", async () => {
    const main = getContactList("list_main")!.name;
    const reviewed = await review(new Backup().list("clist_theirs", main, ["Cleo"]), "overwrite");
    expect(plannedOf(reviewed, "contactList:clist_theirs")?.operation).toBe("create");

    await apply(reviewed);

    expect(getContactList("list_main")?.name).toBe(main);
    expect(getContactList("clist_theirs")?.name).not.toBe(main);
    expect(peopleIn("clist_theirs")).toEqual(["Cleo"]);
  });
});

describe("a flow provider of the same name in the same workspace under another id", () => {
  const OURS = makeProviderId("ws-shared", "bookings");
  beforeEach(() => {
    addWorkspace("ws-shared");
    addProvider(OURS, "ws-shared", "bookings");
    setFlowProviderState({ providerId: OURS, state: "active", approvedBy: "operator" });
  });
  const backup = () => new Backup().workspace("ws-shared").provider("flow_provider_theirs", "ws-shared", "bookings");

  it("is shown as already here, and Keep leaves its settings and approval alone", async () => {
    const before = getFlowProvider(OURS);
    const reviewed = await review(backup(), "skip");
    expect(actionOf(reviewed, "flowProvider:flow_provider_theirs")).toBe("collision");
    expect(plannedOf(reviewed, "flowProvider:flow_provider_theirs")).toEqual({ operation: "keep", targetId: OURS });

    await apply(reviewed);

    expect(getFlowProvider(OURS)).toEqual(before);
    expect(before).toMatchObject({ state: "active", approvedBy: "operator", description: "ours" });
    expect(rows("SELECT id FROM flow_providers")).toEqual([{ id: OURS }]);
  });

  it("Overwrite writes the backup's under the id it has here, as a draft", async () => {
    await apply(await review(backup(), "overwrite"));
    expect(rows("SELECT id, description, state FROM flow_providers")).toEqual([
      { id: OURS, description: "the backup's", state: "draft" },
    ]);
  });
});

describe("a flow provider in a workspace that is matched to the one here", () => {
  // Every instance has a workspace of main's, under an id of its own.
  const SOURCE_ID = makeProviderId("src-main", "bookings");
  beforeEach(() => {
    addWorkspace("our-main", { agentId: "main" });
    registerAgents([{ id: "main", workspace: folderOf("our-main") }]);
  });
  const backup = () =>
    new Backup()
      .agent("main", "src-main", {})
      .workspace("src-main", { agentId: "main" })
      .provider(SOURCE_ID, "src-main", "bookings");

  function writeProviderFile(workspaceId: string, name: string): void {
    const folder = join(folderOf(workspaceId), "trigger-providers", name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "PROVIDER.md"), `---\nname: ${name}\nkind: webhook\n---\n\nReceives ${name} events.\n`);
  }

  it("doesn't stop the flow providers of every workspace from being listed", async () => {
    addWorkspace("ws-other");
    writeProviderFile("ws-other", "news");
    writeProviderFile("our-main", "bookings");
    await apply(await review(backup(), "skip"));

    const found = await discoverFlowProviders();

    expect(found.map(({ workspaceId, name }) => [workspaceId, name])).toEqual([
      ["our-main", "bookings"],
      ["ws-other", "news"],
    ]);
    // It keeps the id a flow of the backup may name.
    expect(getFlowProvider(SOURCE_ID)?.workspaceId).toBe("our-main");
  });

  it("Keep leaves the one of that name here alone", async () => {
    const ours = makeProviderId("our-main", "bookings");
    addProvider(ours, "our-main", "bookings");
    await apply(await review(backup(), "skip"));
    expect(rows("SELECT id, description FROM flow_providers")).toEqual([{ id: ours, description: "ours" }]);
  });
});

describe("a flow that was written here and never built", () => {
  beforeEach(() => {
    addWorkspace("ws-shared", { files: { "flows/digest/FLOW.md": flowText("digest", "ours") } });
  });

  it.each([
    ["in the same folder", "digest"],
    ["in another folder", "digest-copy"],
  ])("is shown as already here, and Keep leaves its files alone: %s", async (_where, folder) => {
    const reviewed = await review(new Backup().workspace("ws-shared").flow("ws-shared", "digest", {}, folder), "skip");
    expect(actionOf(reviewed, "flow:ws-shared::digest")).toBe("collision");
    expect(plannedOf(reviewed, "flow:ws-shared::digest")?.operation).toBe("keep");

    await apply(reviewed);

    expect(read(folderOf("ws-shared"), "flows", "digest", "FLOW.md")).toContain("> ours");
    expect(existsSync(join(folderOf("ws-shared"), "flows", "digest-copy"))).toBe(false);
  });

  it("Overwrite writes the backup's files, and a flow that isn't here still comes in with Keep", async () => {
    const backup = () => new Backup().workspace("ws-shared").flow("ws-shared", "digest").flow("ws-shared", "invites");
    const kept = await review(backup(), "skip");
    expect(actionOf(kept, "flow:ws-shared::invites")).toBe("new");
    await apply(kept);
    expect(read(folderOf("ws-shared"), "flows", "invites", "FLOW.md")).toContain("> the backup's");

    await apply(await review(backup(), "overwrite"));
    expect(read(folderOf("ws-shared"), "flows", "digest", "FLOW.md")).toContain("> the backup's");
  });
});

describe("a flow and the folder it is in, with Overwrite", () => {
  const flowNames = async () => (await listFlows({ workspaceId: "ws-shared" })).map((flow) => flow.name).toSorted();
  const digest = (...path: string[]) => read(folderOf("ws-shared"), "flows", ...path, "FLOW.md");
  beforeEach(() => {
    addWorkspace("ws-shared", { files: { "flows/digest/FLOW.md": flowText("digest", "ours") } });
  });

  it("goes into the folder the flow of its name has here, not into a second one", async () => {
    const backup = new Backup()
      .workspace("ws-shared")
      .flow("ws-shared", "digest", { "notes.md": "new" }, "digest-copy");
    await apply(await review(backup, "overwrite"));
    expect(digest("digest")).toContain("> the backup's");
    expect(read(folderOf("ws-shared"), "flows", "digest", "notes.md")).toBe("new");
    expect(existsSync(join(folderOf("ws-shared"), "flows", "digest-copy"))).toBe(false);
    expect(await flowNames()).toEqual(["digest"]);
  });

  it("names a different flow whose folder it is written to, and Keep leaves that one alone", async () => {
    const backup = () => new Backup().workspace("ws-shared").flow("ws-shared", "invites", {}, "digest");
    const kept = await review(backup(), "skip");
    expect(actionOf(kept, "flow:ws-shared::invites")).toBe("collision");
    expect(kept.plan.warnings).toEqual([]);
    await apply(kept);
    expect(digest("digest")).toContain("> ours");

    const overwritten = await review(backup(), "overwrite");
    expect(overwritten.plan.warnings).toMatchObject([
      { code: "flow_replaces_other", sourceName: "invites", replacedFlows: ["digest"], blocking: false },
    ]);
  });

  it("never goes over a flow that is kept when the backup's flows have swapped folders", async () => {
    getOrchestrationDb().prepare("DELETE FROM workspaces").run();
    addWorkspace("ws-swapped", {
      files: { "flows/a/FLOW.md": flowText("invites", "ours"), "flows/b/FLOW.md": flowText("digest", "ours") },
    });
    const backup = new Backup()
      .workspace("ws-swapped")
      .flow("ws-swapped", "news", {}, "a")
      .flow("ws-swapped", "invites", {}, "b")
      .flow("ws-swapped", "digest", {}, "c");
    const reviewed = await review(backup, "overwrite", {
      perEntity: {
        "flow:ws-swapped::news": "overwrite",
        "flow:ws-swapped::invites": "overwrite",
        "flow:ws-swapped::digest": "skip",
      },
    });
    expect(reviewed.plan.warnings).toEqual([]);
    await apply(reviewed);

    const flows = (folder: string) => realpathSync(join(folderOf("ws-swapped"), "flows", folder));
    expect(realFolderOf(reviewed, "flow:ws-swapped::invites")).toBe(flows("a"));
    expect([flows("a"), flows("b")]).not.toContain(realFolderOf(reviewed, "flow:ws-swapped::news"));
    const text = (folder: string) => read(folderOf("ws-swapped"), "flows", folder, "FLOW.md");
    expect(text("b")).toBe(flowText("digest", "ours"));
    expect(text("a")).toBe(flowText("invites", "the backup's"));
    const names = (await listFlows({ workspaceId: "ws-swapped" })).map((flow) => flow.name).toSorted();
    expect(names).toEqual(["digest", "invites", "news"]);
  });

  it("a workspace that is overwritten leaves a flow in it alone that is kept", async () => {
    const files = {
      "notes.md": "the backup's notes",
      "flows/digest-old/FLOW.md": flowText("digest", "the backup's"),
      "flows/digest/FLOW.md": "the backup's",
    };
    const backup = new Backup().workspace("ws-shared", { files }).flow("ws-shared", "digest", {}, "digest-old");
    const reviewed = await review(backup, "overwrite", {
      perEntity: { "workspace:ws-shared": "overwrite", "flow:ws-shared::digest": "skip" },
    });
    await apply(reviewed);
    expect(read(folderOf("ws-shared"), "notes.md")).toBe("the backup's notes");
    expect(digest("digest")).toBe(flowText("digest", "ours"));
    expect(existsSync(join(folderOf("ws-shared"), "flows", "digest-old"))).toBe(false);
  });

  it("gets a folder of its own when the different flow in its folder is kept", async () => {
    const backup = new Backup()
      .workspace("ws-shared")
      .flow("ws-shared", "invites", {}, "digest")
      .flow("ws-shared", "digest", {}, "digest-moved");
    const reviewed = await review(backup, "overwrite", {
      perEntity: { "flow:ws-shared::invites": "overwrite", "flow:ws-shared::digest": "skip" },
    });
    expect(reviewed.plan.warnings).toEqual([]);
    await apply(reviewed);
    expect(digest("digest")).toContain("> ours");
    expect(await flowNames()).toEqual(["digest", "invites"]);
  });
});

describe("what is in the folder of an overwritten item and is not replaced", () => {
  const here = (...path: string[]) => read(folderOf("ws-shared"), ...path);
  const digest = flowText("digest", "ours");
  const theirs = flowText("digest", "the backup's");
  beforeEach(() => {
    addWorkspace("ws-shared", {
      files: { "flows/digest/FLOW.md": digest, "flows/digest/weekly/FLOW.md": flowText("weekly", "ours") },
    });
  });

  it("stays when a workspace is overwritten: an unticked flow, and a flow and a Memory Space the backup doesn't have", async () => {
    addMemorySpace("our-notes", "ws-shared", "memory");
    const files = {
      "notes.md": "the backup's notes",
      "flows/digest/FLOW.md": theirs,
      "flows/digest/weekly/FLOW.md": "the backup's",
      "memory/READ.md": "the backup's",
    };
    const backup = new Backup().workspace("ws-shared", { files }).flow("ws-shared", "digest");
    await apply(await review(backup, "overwrite", { selectedEntityKeys: ["workspace:ws-shared"] }));

    expect(here("notes.md")).toBe("the backup's notes");
    expect(here("flows", "digest", "FLOW.md")).toBe(digest);
    expect(here("flows", "digest", "weekly", "FLOW.md")).toBe(flowText("weekly", "ours"));
    expect(here("memory", "READ.md")).toBe("Read.\n");
  });

  it("stays when a flow is overwritten that has another one in its folder", async () => {
    const backup = new Backup()
      .workspace("ws-shared")
      .flow("ws-shared", "digest", { "weekly/FLOW.md": "the backup's", "notes.md": "new" });
    await apply(await review(backup, "overwrite"));

    expect(here("flows", "digest", "FLOW.md")).toBe(theirs);
    expect(here("flows", "digest", "notes.md")).toBe("new");
    expect(here("flows", "digest", "weekly", "FLOW.md")).toBe(flowText("weekly", "ours"));
  });

  it("stays when a Memory Space is overwritten whose folder is the whole workspace", async () => {
    addMemorySpace("our-notes", "ws-shared", "");
    const backup = new Backup().workspace("ws-shared").memorySpace("our-notes", "ws-shared", "");
    backup.files.push([`memorySystems/${flowArchiveSegment("our-notes")}/files/flows/digest/FLOW.md`, theirs]);
    await apply(
      await review(backup, "overwrite", {
        perEntity: { "workspace:ws-shared": "skip", "memorySystem:our-notes": "overwrite" },
      }),
    );

    expect(here("README.md")).toBe("# the backup's\n");
    expect(here("flows", "digest", "FLOW.md")).toBe(digest);
  });

  it("an unticked flow keeps its folder, and another flow of the backup gets one of its own", async () => {
    const backup = new Backup()
      .workspace("ws-shared")
      .flow("ws-shared", "invites", {}, "digest")
      .flow("ws-shared", "digest", {}, "digest-moved");
    const reviewed = await review(backup, "overwrite", {
      selectedEntityKeys: ["workspace:ws-shared", "flow:ws-shared::invites"],
    });
    expect(reviewed.plan.warnings).toEqual([]);
    await apply(reviewed);
    expect(here("flows", "digest", "FLOW.md")).toBe(digest);
    const names = (await listFlows({ workspaceId: "ws-shared" })).map((flow) => flow.name).toSorted();
    expect(names).toEqual(["digest", "invites", "weekly"]);
  });

  it("stays in a folder nothing lists: what is new goes beside it", async () => {
    const folder = async () => {
      const { plan } = await review(new Backup().workspace("ws-new"), "skip");
      return String(plan.entities.find((item) => item.sourceKey === "workspace:ws-new")?.folder);
    };
    const first = await folder();
    mkdirSync(first, { recursive: true });
    writeFileSync(join(first, "left.md"), "ours");
    expect(await folder()).toBe(`${first}-2`);
  });
});

describe("a backup that names a folder nothing can be written to", () => {
  // Every numbered name fails the same way, so the search for a free one has to end.
  it.each([
    ["too long a name", () => new Backup().workspace("ws-new", { slug: "w".repeat(300) })],
    [
      "a folder below a file",
      () =>
        new Backup()
          .workspace("ws-shared")
          .flow("ws-shared", "one", {}, "plain/x")
          .flow("ws-shared", "two", {}, "plain/x"),
    ],
  ])("is refused before anything is written: %s", async (_what, backup) => {
    // A name is only too long in a folder that is there; below a missing one it reads as free.
    mkdirSync(join(tmp, "new-workspaces"));
    addWorkspace("ws-shared", { files: { "flows/plain": "a file" } });
    const before = workspaceRows();
    await expect(apply(await review(backup(), "overwrite"))).rejects.toThrow("the plan has no folder here");
    expect(workspaceRows()).toEqual(before);
    expect(read(folderOf("ws-shared"), "flows", "plain")).toBe("a file");
  });

  it("fails and leaves everything as it was when there is no folder for new workspaces yet", async () => {
    addWorkspace("ws-shared", { files: { "notes.md": "ours" } });
    const before = workspaceRows();
    const backup = new Backup()
      .workspace("ws-shared", { files: { "notes.md": "the backup's" } })
      .workspace("ws-new", { slug: "w".repeat(300) });
    await expect(apply(await review(backup, "overwrite"))).rejects.toThrow("ENAMETOOLONG");
    expect(workspaceRows()).toEqual(before);
    expect(read(folderOf("ws-shared"), "notes.md")).toBe("ours");
  });
});

describe("the workspace of an agent people made, on both installations", () => {
  const ours = () => ({ id: "writer", workspace: folderOf("our-writer") });
  const backup = () =>
    new Backup().agent("writer", "their-writer", { "ROLE.md": "the backup's role" }).workspace("their-writer", {
      agentId: "writer",
      createdAt: EARLIER,
      files: { "ROLE.md": "the backup's role", "notes.md": "the backup's notes" },
    });
  beforeEach(() => {
    addWorkspace("our-writer", { agentId: "writer", files: { "ROLE.md": "our role" } });
    registerAgents([ours()]);
  });
  /** What the next start does with the agents' workspaces. */
  const restart = () => ensureAgentWorkspaces([{ id: "writer", name: "writer", workspace: ours().workspace }]);

  it("is shown as already here, and Keep leaves its row and files alone, also after a restart", async () => {
    const before = workspaceRows();
    const reviewed = await review(backup(), "skip");
    expect(actionOf(reviewed, "workspace:their-writer")).toBe("collision");
    expect(plannedOf(reviewed, "workspace:their-writer")).toEqual({ operation: "keep", targetId: "our-writer" });

    await apply(reviewed);
    await restart();

    expect(workspaceRows()).toEqual(before);
    expect(read(folderOf("our-writer"), "ROLE.md")).toBe("our role");
    expect(existsSync(join(folderOf("our-writer"), "notes.md"))).toBe(false);
  });

  it("takes what the backup has in it: a new flow comes in, and a memory folder here stays", async () => {
    mkdirSync(join(folderOf("our-writer"), "memory"), { recursive: true });
    writeFileSync(join(folderOf("our-writer"), "memory", "README.md"), "# ours\n");
    const reviewed = await review(
      backup().flow("their-writer", "invites").memorySpace("writer-memory", "their-writer", "memory"),
      "skip",
    );
    expect(plannedOf(reviewed, "flow:their-writer::invites")).toEqual({
      operation: "create",
      targetId: "our-writer::invites",
    });
    expect(plannedOf(reviewed, "memorySystem:writer-memory")?.operation).toBe("keep");

    await apply(reviewed);

    expect(read(folderOf("our-writer"), "flows", "invites", "FLOW.md")).toContain("> the backup's");
    expect(read(folderOf("our-writer"), "memory", "README.md")).toBe("# ours\n");
  });

  it("Overwrite writes both in place, under the id here", async () => {
    await apply(await review(backup(), "overwrite"));
    await restart();

    expect(workspaceRows()).toEqual([
      { id: "our-writer", agentId: "writer", kind: "agent", localPath: folderOf("our-writer") },
    ]);
    expect(read(folderOf("our-writer"), "ROLE.md")).toBe("the backup's role");
    expect(read(folderOf("our-writer"), "notes.md")).toBe("the backup's notes");
  });

  describe("the workspace kept and its agent overwritten", () => {
    const mixed = { perEntity: { "agent:writer": "overwrite", "workspace:their-writer": "skip" } } as const;
    const withFiles = () => {
      const packed = {
        "ROLE.md": "the backup's role",
        "KNOWLEDGE/guide.md": "the backup's guide",
        "work/draft.md": "the backup's draft",
      };
      const made = new Backup().agent("writer", "their-writer", packed);
      made.files.push(["agents/writer/skills/rhyme/SKILL.md", "the backup's skill"]);
      return made.workspace("their-writer", { agentId: "writer", files: { "work/draft.md": "the backup's draft" } });
    };
    const ourFiles = {
      "mine.md": "at the top, not in the backup",
      "work/draft.md": "our draft",
      "skills/ours/SKILL.md": "our skill",
    };
    const files = () =>
      Object.fromEntries(
        ["ROLE.md", "KNOWLEDGE/guide.md", "skills/rhyme/SKILL.md", ...Object.keys(ourFiles)].map((name) => {
          const file = join(folderOf("our-writer"), name);
          return [name, existsSync(file) ? readFileSync(file, "utf-8") : null];
        }),
      );
    beforeEach(() => {
      for (const [name, content] of Object.entries(ourFiles)) {
        mkdirSync(dirname(join(folderOf("our-writer"), name)), { recursive: true });
        writeFileSync(join(folderOf("our-writer"), name), content);
      }
    });

    it("writes only what defines the agent and its skills, deletes nothing, and says so before the import", async () => {
      const before = rows("SELECT * FROM workspaces");
      const reviewed = await review(withFiles(), "overwrite", mixed);
      expect(reviewed.plan.warnings).toMatchObject([
        { code: "agent_files_replaced", sourceName: "writer", blocking: false },
      ]);
      await apply(reviewed);

      expect(files()).toEqual({
        ...ourFiles,
        "ROLE.md": "the backup's role",
        "KNOWLEDGE/guide.md": "the backup's guide",
        "skills/rhyme/SKILL.md": "the backup's skill",
      });
      expect(rows("SELECT * FROM workspaces")).toEqual(before);
      expect(readPlayerOneAgents().find((agent) => agent.id === "writer")?.workspace).toBe(folderOf("our-writer"));
    });

    it("puts the replaced files back when the import fails", async () => {
      const before = files();
      const reviewed = await review(withFiles(), "overwrite", mixed);
      await expect(apply(reviewed, failsAtTheEnd(1))).rejects.toThrow("a later step failed");
      expect(files()).toEqual(before);
    });

    it("isn't said when the workspace is overwritten too, or the agent is kept", async () => {
      expect((await review(withFiles(), "overwrite")).plan.warnings).toEqual([]);
      expect((await review(withFiles(), "skip")).plan.warnings).toEqual([]);
    });
  });

  it("an agent that was moved to another folder since stays there, and its workspace and flows stay where they are", async () => {
    const moved = join(tmp, "work", "moved");
    mkdirSync(moved, { recursive: true });
    registerAgents([{ id: "writer", workspace: moved }]);
    const reviewed = await review(
      backup().flow("their-writer", "invites", {}, "invites", { triggerStates: [] }),
      "overwrite",
    );
    expect(reviewed.plan.warnings).toMatchObject([{ code: "agent_files_replaced", sourceName: "writer" }]);
    await apply(reviewed);

    expect(readPlayerOneAgents().find((agent) => agent.id === "writer")?.workspace).toBe(moved);
    expect(read(moved, "ROLE.md")).toBe("the backup's role");
    expect(workspaceRows()).toMatchObject([{ id: "our-writer", agentId: "writer", localPath: folderOf("our-writer") }]);
    expect(read(folderOf("our-writer"), "notes.md")).toBe("the backup's notes");
    expect((await listFlows({ workspaceId: "our-writer" })).map((flow) => flow.name)).toEqual(["invites"]);
  });

  it("a new agent gets only what is missing in a workspace an agent of its name left behind", async () => {
    registerAgents([]);
    const files = { "ROLE.md": "the backup's role", "KNOWLEDGE/guide.md": "the backup's guide" };
    await apply(await review(new Backup().agent("writer", "their-writer", files), "skip"));
    expect(read(folderOf("our-writer"), "ROLE.md")).toBe("our role");
    expect(read(folderOf("our-writer"), "KNOWLEDGE", "guide.md")).toBe("the backup's guide");
  });

  it("names the other agent whose files go when two agents share the folder, unless both are overwritten", async () => {
    registerAgents([ours(), { id: "kai", workspace: ours().workspace }]);
    const alone = await review(backup(), "overwrite");
    expect(alone.plan.warnings).toMatchObject([
      { code: "agent_shares_folder", sourceName: "writer", agentName: "kai", blocking: false },
    ]);
    expect((await review(backup(), "skip")).plan.warnings).toEqual([]);
    const both = backup().agent("kai", "their-kai", { "ROLE.md": "the backup's role" });
    expect((await review(both, "overwrite")).plan.warnings).toEqual([]);
  });

  it("counts an agent with a damaged registration among those that share the folder", async () => {
    mkdirSync(dirname(agentFilePath("kai")), { recursive: true });
    writeFileSync(agentFilePath("kai"), JSON.stringify({ agent: { workspace: ours().workspace } }));
    expect((await review(backup(), "overwrite")).plan.warnings).toMatchObject([
      { code: "agent_shares_folder", sourceName: "writer", agentName: "kai" },
    ]);
  });

  it("says that nothing is written when a Memory Space that stays is the whole folder", async () => {
    addMemorySpace("our-notes", "our-writer", "");
    const reviewed = await review(backup(), "overwrite", {
      perEntity: { "agent:writer": "overwrite", "workspace:their-writer": "skip" },
    });
    const agentInMemory = { code: "agent_in_memory", sourceName: "writer", memoryName: "Our notes", blocking: false };
    expect(reviewed.plan.warnings).toMatchObject([agentInMemory]);
    expect((await review(backup(), "overwrite")).plan.warnings).toMatchObject([
      agentInMemory,
      { code: "workspace_is_memory", sourceName: "their-writer", memoryName: "Our notes", blocking: false },
    ]);
    await apply(reviewed);
    expect(read(folderOf("our-writer"), "ROLE.md")).toBe("our role");
  });

  it("an agent that is kept keeps its own files and skills when its workspace is overwritten, and the review says so", async () => {
    const skill = join(folderOf("our-writer"), "skills", "rhyme", "SKILL.md");
    mkdirSync(dirname(skill), { recursive: true });
    writeFileSync(skill, "our rhyme");
    const files = {
      "ROLE.md": "the backup's role",
      "KNOWLEDGE/guide.md": "the backup's guide",
      "skills/rhyme/SKILL.md": "the backup's rhyme",
      "work/plan.md": "the backup's plan",
    };
    const made = new Backup()
      .agent("writer", "their-writer", { "ROLE.md": "the backup's role" })
      .workspace("their-writer", { agentId: "writer", files });
    const reviewed = await review(made, "overwrite", {
      perEntity: { "agent:writer": "skip", "workspace:their-writer": "overwrite" },
    });
    expect(reviewed.plan.warnings).toMatchObject([
      { code: "agent_stays", sourceName: "their-writer", agentName: "writer", blocking: false },
    ]);
    await apply(reviewed);

    expect(read(folderOf("our-writer"), "ROLE.md")).toBe("our role");
    expect(existsSync(join(folderOf("our-writer"), "KNOWLEDGE"))).toBe(false);
    expect(readFileSync(skill, "utf-8")).toBe("our rhyme");
    expect(read(folderOf("our-writer"), "work", "plan.md")).toBe("the backup's plan");
  });

  it.each([
    ["belongs to nobody", undefined],
    ["belonged to the agent when it was here before", "writer"],
  ])("a new agent leaves the files of another agent that stays in its folder alone: it %s", async (_whose, agentId) => {
    getOrchestrationDb().prepare("DELETE FROM workspaces").run();
    addWorkspace("ws-kai", { ...(agentId ? { agentId } : {}), files: { "ROLE.md": "kai's role" } });
    registerAgents([{ id: "kai", workspace: folderOf("ws-kai") }]);
    const files = { "ROLE.md": "the backup's role", "work/plan.md": "the backup's plan" };
    const reviewed = await review(
      new Backup().agent("writer", "ws-kai", files).workspace("ws-kai", { agentId: "writer", files }),
      "overwrite",
    );
    expect(plannedOf(reviewed, "agent:writer")?.operation).toBe("create");
    expect(reviewed.plan.warnings).toMatchObject([{ code: "agent_stays", sourceName: "ws-kai", agentName: "kai" }]);
    await apply(reviewed);

    expect(read(folderOf("ws-kai"), "ROLE.md")).toBe("kai's role");
    expect(read(folderOf("ws-kai"), "work", "plan.md")).toBe("the backup's plan");
  });

  it("the agent alone, without its workspace item, is written to the workspace it has here", async () => {
    await apply(
      await review(new Backup().agent("writer", "their-writer", { "ROLE.md": "the backup's role" }), "overwrite"),
    );
    await restart();
    expect(workspaceRows().map((row) => row.id)).toEqual(["our-writer"]);
    expect(read(folderOf("our-writer"), "ROLE.md")).toBe("the backup's role");
  });

  it("a new agent whose workspace is here and kept gets only what is missing there", async () => {
    registerAgents([]);
    addWorkspace("their-writer", {
      agentId: "writer",
      files: { "ROLE.md": "left here", "skills/rhyme/SKILL.md": "our rhyme" },
    });
    getOrchestrationDb().prepare("DELETE FROM workspaces WHERE id = 'our-writer'").run();
    const before = rows("SELECT * FROM workspaces");
    const made = new Backup().agent("writer", "their-writer", {
      "ROLE.md": "the backup's role",
      "KNOWLEDGE/guide.md": "the backup's guide",
      "work/draft.md": "the backup's draft",
    });
    made.files.push(["agents/writer/skills/rhyme/SKILL.md", "the backup's rhyme"]);
    made.files.push(["agents/writer/skills/count/SKILL.md", "the backup's count"]);
    const reviewed = await review(made.workspace("their-writer", { agentId: "writer" }), "skip");
    expect(plannedOf(reviewed, "agent:writer")?.operation).toBe("create");
    expect(plannedOf(reviewed, "workspace:their-writer")?.operation).toBe("keep");
    await apply(reviewed);

    const here = (...path: string[]) => read(folderOf("their-writer"), ...path);
    expect(here("ROLE.md")).toBe("left here");
    expect(here("KNOWLEDGE", "guide.md")).toBe("the backup's guide");
    expect(here("skills", "rhyme", "SKILL.md")).toBe("our rhyme");
    expect(here("skills", "count", "SKILL.md")).toBe("the backup's count");
    expect(existsSync(join(folderOf("their-writer"), "work"))).toBe(false);
    expect(rows("SELECT * FROM workspaces")).toEqual(before);
  });

  it("an agent that isn't here comes with its workspace, as before", async () => {
    registerAgents([]);
    getOrchestrationDb().prepare("DELETE FROM workspaces").run();
    const reviewed = await review(backup(), "skip");
    expect(plannedOf(reviewed, "workspace:their-writer")).toEqual({ operation: "create", targetId: "their-writer" });
    await apply(reviewed);
    expect(workspaceRows()).toMatchObject([{ id: "their-writer", agentId: "writer", kind: "agent" }]);
  });

  it("an agent whose registration is damaged counts as here: Keep leaves the registration and its files alone", async () => {
    registerAgents([]);
    mkdirSync(dirname(agentFilePath("writer")), { recursive: true });
    writeFileSync(agentFilePath("writer"), "{ not json");
    const reviewed = await review(backup(), "skip");
    expect(actionOf(reviewed, "agent:writer")).toBe("collision");
    expect(plannedOf(reviewed, "agent:writer")?.operation).toBe("keep");
    expect(plannedOf(reviewed, "workspace:their-writer")).toEqual({ operation: "keep", targetId: "our-writer" });

    await apply(reviewed);

    expect(read(agentFilePath("writer"))).toBe("{ not json");
    expect(read(folderOf("our-writer"), "ROLE.md")).toBe("our role");
  });
});

describe("an agent whose registration is damaged, with Overwrite", () => {
  const works = () => join(tmp, "work", "damaged-writer");
  const damaged = () => JSON.stringify({ schemaVersion: 1, agent: { id: "writer", name: 5, workspace: works() } });
  const profile = () => join(dirname(agentFilePath("writer")), "profile.json");
  const backup = () => new Backup().agent("writer", "their-writer", { "ROLE.md": "the backup's role" });
  beforeEach(async () => {
    vi.stubEnv("PLAYER_ONE_AGENT_FILES", "only");
    mkdirSync(works(), { recursive: true });
    writeFileSync(join(works(), "ROLE.md"), "our role");
    mkdirSync(dirname(agentFilePath("writer")), { recursive: true });
    writeFileSync(agentFilePath("writer"), damaged());
    writeFileSync(profile(), JSON.stringify({ agentId: "writer", role: "worker" }));
    loadToolConfigCache();
    await setAgentToolConfig("writer", { group: "coordinator", deny: ["exec"] });
  });

  it("is replaced as the agent it is: it keeps its folder and its stored tool settings", async () => {
    expect(readPlayerOneAgents().map((agent) => agent.id)).not.toContain("writer");
    const tools = getAgentToolConfig("writer");
    const reviewed = await review(backup(), "overwrite");
    expect(plannedOf(reviewed, "agent:writer")?.operation).toBe("overwrite");
    await apply(reviewed);

    expect(readPlayerOneAgents().find((agent) => agent.id === "writer")).toMatchObject({
      name: "writer of the backup",
      workspace: works(),
    });
    expect(read(works(), "ROLE.md")).toBe("the backup's role");
    expect(tools).toMatchObject({ deny: ["exec"] });
    expect(getAgentToolConfig("writer")).toEqual(tools);
  });

  it("is left exactly as it was when the import fails", async () => {
    await expect(apply(await review(backup(), "overwrite"), failsAtTheEnd(1))).rejects.toThrow("a later step failed");
    expect(read(agentFilePath("writer"))).toBe(damaged());
    expect(read(profile())).toContain('"worker"');
    expect(existsSync(agentDeletionTombstonePath("writer"))).toBe(false);
    expect(read(works(), "ROLE.md")).toBe("our role");
    expect(getAgentToolConfig("writer")).toMatchObject({ deny: ["exec"] });
  });
});

describe("the workspace of an agent that is here and has none of its own to match", () => {
  it("comes in as a workspace of its own, in a project, and the agent keeps working where it did", async () => {
    // Not registered as a workspace yet: that is what the next start does.
    const works = join(tmp, "work", "elsewhere");
    mkdirSync(works, { recursive: true });
    registerAgents([{ id: "writer", workspace: works }]);
    const reviewed = await review(
      new Backup()
        .agent("writer", "their-writer", {})
        .workspace("their-writer", { agentId: "writer", createdAt: EARLIER, files: { "notes.md": "kept safe" } }),
      "skip",
    );
    await apply(reviewed);
    await ensureAgentWorkspaces([{ id: "writer", name: "writer", workspace: works }]);

    const brought = workspaceRows().find((row) => row.id === "their-writer");
    expect(brought).toMatchObject({ agentId: null, kind: "workspace" });
    expect(read(String(brought?.localPath), "notes.md")).toBe("kept safe");
    expect(getProjectLink(DEFAULT_PROJECT_ID, "workspace", "their-writer")).not.toBeNull();
    expect(workspaceRows().filter((row) => row.agentId === "writer")).toMatchObject([{ localPath: works }]);
  });

  it("stops before the import when the backup brings the agent a second Memory Space of its own, and imports the rest without it", async () => {
    const works = join(tmp, "work", "elsewhere");
    mkdirSync(works, { recursive: true });
    registerAgents([{ id: "writer", workspace: works }]);
    addWorkspace("ws-notes");
    addMemorySpace("our-notes", "ws-notes", "");
    getOrchestrationDb()
      .prepare("UPDATE memory_systems SET space_kind = 'agent', owner_agent_id = 'writer' WHERE slug = 'our-notes'")
      .run();
    const backup = () =>
      new Backup()
        .agent("writer", "their-writer", {})
        .workspace("their-writer", { agentId: "writer", files: { "notes.md": "brought" } })
        .memorySpace("writer-memory", "their-writer", "memory", "writer");

    const stopped = await review(backup(), "skip");
    expect(stopped.plan.warnings).toMatchObject([
      { code: "workspace_beside", sourceName: "their-writer", agentName: "writer" },
      { code: "agent_memory_taken", agentName: "writer", sourceName: "writer-memory", blocking: true },
    ]);
    await expect(apply(stopped)).rejects.toThrow("agent_memory_taken");
    expect(workspaceRows().map((row) => row.id)).toEqual(["ws-notes"]);

    const rest = await review(backup(), "skip", { selectedEntityKeys: ["workspace:their-writer"] });
    expect(rest.plan.warnings).toMatchObject([{ code: "workspace_beside", blocking: false }]);
    await apply(rest);
    expect(workspaceRows().map((row) => row.id)).toEqual(["their-writer", "ws-notes"]);
  });

  it("overwritten with its workspace, the agent gets what defines it, and the workspace comes in beside its folder", async () => {
    const works = join(tmp, "work", "main-default");
    mkdirSync(join(works, "work"), { recursive: true });
    writeFileSync(join(works, "work", "plan.md"), "our plan");
    registerAgents([{ id: "main" }], { workspace: works });
    const backup = new Backup()
      .agent("main", "src-main", { "ROLE.md": "the backup's role", "work/plan.md": "the backup's plan" })
      .workspace("src-main", { agentId: "main", files: { "work/plan.md": "the backup's plan" } });
    const reviewed = await review(backup, "overwrite");
    expect(reviewed.plan.warnings).toMatchObject([
      { code: "agent_files_replaced", sourceName: "main" },
      { code: "workspace_beside", sourceName: "src-main", agentName: "main", blocking: false },
    ]);
    await apply(reviewed);
    await ensureAgentWorkspaces([{ id: "main", name: "main", workspace: works }]);

    expect(read(works, "ROLE.md")).toBe("the backup's role");
    expect(read(works, "work", "plan.md")).toBe("our plan");
    expect(realFolderOf(reviewed, "agent:main")).toBe(realpathSync(works));
    expect(realFolderOf(reviewed, "workspace:src-main")).not.toBe(realpathSync(works));
    const brought = workspaceRows().find((row) => row.id === "src-main");
    expect(brought).toMatchObject({ agentId: null, kind: "workspace" });
    expect(read(String(brought?.localPath), "work", "plan.md")).toBe("the backup's plan");
    expect(workspaceRows().filter((row) => row.agentId === "main")).toMatchObject([{ localPath: works }]);
  });

  it.each(["~/writer-home", "~/writer-link"])(
    "an agent whose folder is written as %s is overwritten there",
    async (folder) => {
      const works = resolveUserPath("~/writer-home");
      expect(works.startsWith(tmp)).toBe(true);
      mkdirSync(works, { recursive: true });
      symlinkSync(works, resolveUserPath("~/writer-link"), "dir");
      writeFileSync(join(works, "mine.md"), "ours");
      registerAgents([{ id: "writer", workspace: folder }]);

      const reviewed = await review(
        new Backup().agent("writer", "their-writer", { "ROLE.md": "the backup's" }),
        "overwrite",
      );
      await apply(reviewed);

      expect(realFolderOf(reviewed, "agent:writer")).toBe(realpathSync(works));
      expect(read(resolveUserPath(folder), "ROLE.md")).toBe("the backup's");
      expect(read(resolveUserPath(folder), "mine.md")).toBe("ours");
      const row = workspaceRows().find(({ agentId }) => agentId === "writer");
      expect(realpathSync(String(row?.localPath))).toBe(realpathSync(works));
      expect(existsSync(join(process.cwd(), "~"))).toBe(false);
    },
  );

  it("a second import with Overwrite gives the agent neither that workspace nor its folder", async () => {
    const works = join(tmp, "work", "elsewhere");
    mkdirSync(works, { recursive: true });
    registerAgents([{ id: "writer", workspace: works }]);
    const backup = () =>
      new Backup()
        .agent("writer", "their-writer", { "ROLE.md": "the backup's role" })
        .workspace("their-writer", { agentId: "writer", createdAt: EARLIER, files: { "notes.md": "v1" } });
    const restart = () => ensureAgentWorkspaces([{ id: "writer", name: "writer", workspace: works }]);
    await apply(await review(backup(), "skip"));
    await restart();
    const before = workspaceRows();

    await apply(await review(backup(), "overwrite"));
    await restart();

    expect(workspaceRows()).toEqual(before);
    expect(readPlayerOneAgents().find((agent) => agent.id === "writer")?.workspace).toBe(works);
    expect(read(works, "ROLE.md")).toBe("the backup's role");
  });

  it("main that works in the default workspace without a registration of its own is here, and Keep leaves its files alone", async () => {
    const works = join(tmp, "work", "main-default");
    mkdirSync(works, { recursive: true });
    writeFileSync(join(works, "ROLE.md"), "ours");
    registerAgents([], { workspace: works });
    const reviewed = await review(new Backup().agent("main", "src-main", { "ROLE.md": "the backup's role" }), "skip");
    expect(plannedOf(reviewed, "agent:main")?.operation).toBe("keep");
    await apply(reviewed);
    expect(read(works, "ROLE.md")).toBe("ours");
  });

  it("main with only the default workspace keeps its folder when it is overwritten", async () => {
    const works = join(tmp, "work", "main-default");
    mkdirSync(works, { recursive: true });
    writeFileSync(join(works, "plans.md"), "ours");
    registerAgents([{ id: "main" }], { workspace: works });

    await apply(await review(new Backup().agent("main", "src-main", { "ROLE.md": "the backup's role" }), "overwrite"));

    expect(readPlayerOneAgents().find((agent) => agent.id === "main")?.workspace).toBe(works);
    expect(read(works, "plans.md")).toBe("ours");
    expect(read(works, "ROLE.md")).toBe("the backup's role");
  });
});

describe("an agent that is not registered here while others are", () => {
  const files = { "ROLE.md": "the backup's role", "KNOWLEDGE/guide.md": "the backup's guide" };
  const backup = (id: string) =>
    new Backup()
      .agent(id, "their-files", files)
      .workspace("their-files", { agentId: id, files: { ...files, "work/plan.md": "the backup's plan" } })
      .flow("their-files", "invites");
  const agentHere = (id: string) => readPlayerOneAgents().find((agent) => agent.id === id);
  // What the next start does with the agents' workspaces.
  const restart = (id: string) =>
    ensureAgentWorkspaces([{ id, name: id, workspace: String(agentHere(id)?.workspace) }]);
  const general = () => ({ id: "general", workspace: join(tmp, "work", "general") });
  const setUpFor = () => join(tmp, "work", "set-up-for-main");
  beforeEach(() => {
    // As after a first start on a config without main: a folder is named and filled for it, but it is no agent.
    mkdirSync(setUpFor(), { recursive: true });
    writeFileSync(join(setUpFor(), "AGENTS.md"), "ours");
    registerAgents([general()], { workspace: setUpFor() });
  });

  it.each(["skip", "overwrite"] as const)("main comes in whole, in one workspace, with %s", async (rule) => {
    const reviewed = await review(backup("main"), rule);
    expect(reviewed.diff.entities.map(({ action }) => action)).toEqual(["new", "new", "new"]);
    expect(reviewed.plan.warnings).toEqual([]);
    await apply(reviewed);
    await restart("main");

    const works = String(agentHere("main")?.workspace);
    expect(read(works, "ROLE.md")).toBe("the backup's role");
    expect(read(works, "work", "plan.md")).toBe("the backup's plan");
    expect(read(works, "flows", "invites", "FLOW.md")).toContain("> the backup's");
    expect(workspaceRows()).toMatchObject([{ id: "their-files", agentId: "main", kind: "agent", localPath: works }]);
    expect(read(setUpFor(), "AGENTS.md")).toBe("ours");
    expect(existsSync(join(setUpFor(), "ROLE.md"))).toBe(false);
  });

  it.each(["skip", "overwrite"] as const)(
    "main's old folder that is no workspace stays as it is, with %s",
    async (rule) => {
      const old = join(tmp, "state", "workspace-main");
      mkdirSync(old, { recursive: true });
      writeFileSync(join(old, "ROLE.md"), "our role");
      const reviewed = await review(backup("main"), rule);
      expect(reviewed.plan.warnings).toEqual([]);
      await apply(reviewed);
      expect(readdirSync(old)).toEqual(["ROLE.md"]);
      expect(read(old, "ROLE.md")).toBe("our role");
      expect(read(String(agentHere("main")?.workspace), "ROLE.md")).toBe("the backup's role");
    },
  );

  describe.each(["main", "writer"])("%s, whose old workspace is still here", (id) => {
    const old = () => folderOf("our-files");
    beforeEach(() =>
      addWorkspace("our-files", { agentId: id, files: { "ROLE.md": "our role", "work/plan.md": "our plan" } }),
    );

    it("Keep replaces no file there, adds only what is missing of the agent's own, and the review says so", async () => {
      const before = workspaceRows();
      const reviewed = await review(backup(id), "skip");
      expect(plannedOf(reviewed, `agent:${id}`)?.operation).toBe("create");
      expect(plannedOf(reviewed, "workspace:their-files")).toEqual({ operation: "keep", targetId: "our-files" });
      expect(reviewed.plan.warnings).toEqual([
        { code: "agent_joins_folder", entityKey: `agent:${id}`, sourceName: id, blocking: false },
      ]);
      await apply(reviewed);
      await restart(id);

      expect(agentHere(id)?.workspace).toBe(old());
      expect(read(old(), "ROLE.md")).toBe("our role");
      expect(read(old(), "work", "plan.md")).toBe("our plan");
      expect(read(old(), "KNOWLEDGE", "guide.md")).toBe("the backup's guide");
      expect(read(old(), "flows", "invites", "FLOW.md")).toContain("> the backup's");
      expect(workspaceRows()).toEqual(before);
    });

    it("Overwrite leaves a flow there alone that is kept", async () => {
      const ourFlow = join(old(), "flows", "invites", "FLOW.md");
      mkdirSync(dirname(ourFlow), { recursive: true });
      writeFileSync(ourFlow, flowText("invites", "ours"));
      const theirs = new Backup()
        .agent(id, "their-files", files)
        .workspace("their-files", { agentId: id, files: { ...files, "flows/invites/FLOW.md": "the backup's" } })
        .flow("their-files", "invites");
      const reviewed = await review(theirs, "overwrite", {
        perEntity: {
          [`agent:${id}`]: "overwrite",
          "workspace:their-files": "overwrite",
          "flow:their-files::invites": "skip",
        },
      });
      expect(reviewed.plan.warnings).toMatchObject([{ code: "agent_joins_replaced" }]);
      await apply(reviewed);
      expect(read(old(), "ROLE.md")).toBe("the backup's role");
      expect(readFileSync(ourFlow, "utf-8")).toBe(flowText("invites", "ours"));
    });

    it("Overwrite writes both in place, and the review says that files there are replaced", async () => {
      writeFileSync(join(old(), "mine.md"), "ours");
      const reviewed = await review(backup(id), "overwrite");
      expect(plannedOf(reviewed, "workspace:their-files")).toEqual({ operation: "overwrite", targetId: "our-files" });
      expect(reviewed.plan.warnings).toEqual([
        { code: "agent_joins_replaced", entityKey: `agent:${id}`, sourceName: id, blocking: false },
      ]);
      await apply(reviewed);
      await restart(id);

      expect(agentHere(id)?.workspace).toBe(old());
      expect(read(old(), "ROLE.md")).toBe("the backup's role");
      expect(read(old(), "work", "plan.md")).toBe("the backup's plan");
      expect(read(old(), "mine.md")).toBe("ours");
      expect(workspaceRows()).toMatchObject([{ id: "our-files", agentId: id, kind: "agent", localPath: old() }]);
    });
  });

  describe.each(["main", "writer"])("%s, whose old workspace has nothing in its folder", (id) => {
    const old = () => folderOf("our-files");
    beforeEach(() => addWorkspace("our-files", { agentId: id }));

    describe.each(["skip", "overwrite"] as const)("with %s", (rule) => {
      it.each(["empty", "gone"])("the agent comes in whole, into that folder: %s", async (state) => {
        if (state === "gone") {
          rmSync(old(), { recursive: true });
        }
        const reviewed = await review(backup(id), rule);
        expect(reviewed.diff.entities.map(({ action }) => action)).toEqual(["new", "new", "new"]);
        expect(reviewed.plan.warnings).toEqual([]);
        await apply(reviewed);
        await restart(id);

        expect(agentHere(id)?.workspace).toBe(old());
        expect(read(old(), "ROLE.md")).toBe("the backup's role");
        expect(read(old(), "work", "plan.md")).toBe("the backup's plan");
        expect(read(old(), "flows", "invites", "FLOW.md")).toContain("> the backup's");
        expect(workspaceRows()).toMatchObject([{ id: "our-files", agentId: id, kind: "agent", localPath: old() }]);
      });

      it("a file that comes there after the review stops the import", async () => {
        const reviewed = await review(backup(id), rule);
        writeFileSync(join(old(), "ROLE.md"), "ours");
        await expect(apply(reviewed)).rejects.toThrow("changed after review");
        expect(readdirSync(old())).toEqual(["ROLE.md"]);
        expect(read(old(), "ROLE.md")).toBe("ours");
      });

      it("a file that comes there while the import runs stays, and the rest comes in", async () => {
        await apply(await review(backup(id), rule), {
          onArchiveOpened: () => {
            mkdirSync(join(old(), "work"));
            writeFileSync(join(old(), "ROLE.md"), "ours");
            writeFileSync(join(old(), "work", "plan.md"), "ours");
          },
        });
        expect(read(old(), "ROLE.md")).toBe("ours");
        expect(read(old(), "work", "plan.md")).toBe("ours");
        expect(read(old(), "KNOWLEDGE", "guide.md")).toBe("the backup's guide");
      });
    });

    it("when the backup's workspace is mapped to a different workspace here under Keep, working files are not added and the review says so", async () => {
      addWorkspace("ws-other", { files: { "ROLE.md": "their role here", "work/ours.md": "our work" } });
      const theirs = new Backup()
        .agent(id, "their-files", { ...files, "work/plan.md": "the backup's plan" })
        .workspace("their-files", { agentId: id, files: { ...files, "work/plan.md": "the backup's plan" } });
      const reviewed = await review(theirs, "skip", {
        entityIdMap: { "workspace:their-files": "ws-other" },
      });
      expect(plannedOf(reviewed, "workspace:their-files")).toEqual({ operation: "keep", targetId: "ws-other" });
      expect(reviewed.plan.warnings).toEqual([
        { code: "agent_joins_folder", entityKey: `agent:${id}`, sourceName: id, blocking: false },
      ]);
      await apply(reviewed);
      expect(read(folderOf("ws-other"), "ROLE.md")).toBe("their role here");
      expect(read(folderOf("ws-other"), "work", "ours.md")).toBe("our work");
      expect(read(folderOf("ws-other"), "KNOWLEDGE", "guide.md")).toBe("the backup's guide");
      expect(existsSync(join(folderOf("ws-other"), "work", "plan.md"))).toBe(false);
    });

    it("when the backup's workspace is explicitly mapped onto the agent's own emptied workspace under Keep, its name and description stay ours", async () => {
      getOrchestrationDb()
        .prepare("UPDATE workspaces SET name = ?, description = ? WHERE id = 'our-files'")
        .run("Our kept workspace", "Our kept description");
      const theirs = new Backup()
        .agent(id, "their-files", { ...files, "work/plan.md": "the backup's plan" })
        .workspace("their-files", {
          agentId: id,
          description: "the backup's description",
          files: { ...files, "work/plan.md": "the backup's plan" },
        });
      const reviewed = await review(theirs, "skip", {
        entityIdMap: { "workspace:their-files": "our-files" },
      });
      expect(plannedOf(reviewed, "workspace:their-files")).toEqual({ operation: "keep", targetId: "our-files" });
      expect(reviewed.plan.warnings).toEqual([
        { code: "agent_joins_folder", entityKey: `agent:${id}`, sourceName: id, blocking: false },
      ]);
      await apply(reviewed);
      expect(rows("SELECT id, name, description FROM workspaces WHERE id = 'our-files'")).toEqual([
        { id: "our-files", name: "Our kept workspace", description: "Our kept description" },
      ]);
      expect(existsSync(join(old(), "work", "plan.md"))).toBe(false);
    });
  });

  it("an agent without its workspace item comes in whole into its old folder that is empty", async () => {
    addWorkspace("our-files", { agentId: "writer" });
    const reviewed = await review(
      new Backup().agent("writer", "their-files", { ...files, "work/plan.md": "x" }),
      "skip",
    );
    expect(reviewed.plan.warnings).toEqual([]);
    await apply(reviewed);
    expect(read(folderOf("our-files"), "work", "plan.md")).toBe("x");
  });

  it.each(["a link without its target", "below a link without its target"])(
    "an old folder that can't be reached counts as in use: %s",
    async (what) => {
      addWorkspace("our-files", { agentId: "writer" });
      rmSync(folderOf("our-files"), { recursive: true });
      const link = join(tmp, "work", "volume");
      symlinkSync(join(tmp, "not-mounted"), link, "dir");
      const folder = what.startsWith("below") ? join(link, "files") : link;
      getOrchestrationDb().prepare("UPDATE workspaces SET localPath = ? WHERE id = 'our-files'").run(folder);
      const reviewed = await review(backup("writer"), "skip");
      expect(plannedOf(reviewed, "workspace:their-files")?.operation).toBe("keep");
      expect(reviewed.plan.warnings).toMatchObject([{ code: "agent_joins_folder" }]);
    },
  );

  it.skipIf(process.getuid?.() === 0)("an old folder that can't be read counts as in use", async () => {
    addWorkspace("our-files", { agentId: "writer" });
    chmodSync(folderOf("our-files"), 0o000);
    try {
      const reviewed = await review(backup("writer"), "skip");
      expect(plannedOf(reviewed, "workspace:their-files")?.operation).toBe("keep");
      expect(reviewed.plan.warnings).toMatchObject([{ code: "agent_joins_folder" }]);
    } finally {
      chmodSync(folderOf("our-files"), 0o755);
    }
  });

  it("main counts as here with a damaged registration, with no agent registered, and when the config can't be read", () => {
    const folders = () => agentFoldersHere().map((agent) => agent.id);
    expect(agentHereCheck()("main")).toBe(false);
    expect(folders()).toEqual(["general"]);

    mkdirSync(dirname(agentFilePath("main")), { recursive: true });
    writeFileSync(agentFilePath("main"), "{ not json");
    expect(agentHereCheck()("main")).toBe(true);
    expect(folders()).toEqual(["general", "main"]);
    rmSync(agentFilePath("main"));

    registerAgents([], { workspace: setUpFor() });
    expect(agentHereCheck()("main")).toBe(true);
    expect(agentFoldersHere()).toEqual([{ id: "main", folder: setUpFor() }]);

    writeFileSync(join(tmp, "state", "1p.json"), "{ not json");
    expect(agentHereCheck()("main")).toBe(true);
  });

  it("main keeps its folder with Overwrite while no agent is registered", async () => {
    registerAgents([], { workspace: setUpFor() });
    await apply(
      await review(new Backup().agent("main", "their-files", { "ROLE.md": "the backup's role" }), "overwrite"),
    );
    expect(agentHere("main")?.workspace).toBe(setUpFor());
    expect(read(setUpFor(), "ROLE.md")).toBe("the backup's role");
    expect(read(setUpFor(), "AGENTS.md")).toBe("ours");
  });
});

describe("the warning on a flow that names a list or provider by the backup's id", () => {
  beforeEach(() => {
    addWorkspace("ws-shared");
    createContactList({ id: "clist_ours", name: "Event guests" });
    addProvider(makeProviderId("ws-shared", "bookings"), "ws-shared", "bookings");
  });
  const base = () =>
    new Backup()
      .workspace("ws-shared")
      .list("clist_theirs", "Event guests", ["Cleo"])
      .provider("flow_provider_theirs", "ws-shared", "bookings");
  const codes = ({ plan }: Reviewed) =>
    plan.warnings.map(({ code, sourceName, blocking }) => ({ code, sourceName, blocking }));
  const LIST = { code: "contact_list_other_id", sourceName: "Event guests", blocking: false };
  const PROVIDER = { code: "flow_provider_other_id", sourceName: "bookings", blocking: false };

  it.each(["skip", "overwrite"] as const)("names only what a flow of the import uses, with %s", async (rule) => {
    const usesList = base().flow("ws-shared", "invites", { "bindings.json": '{"guestsListId":"clist_theirs"}' });
    expect(codes(await review(usesList, rule))).toEqual([LIST]);
    const usesProvider = base().flow("ws-shared", "alerts", {
      "manifest.json": '{"providerId":"flow_provider_theirs"}',
    });
    expect(codes(await review(usesProvider, rule))).toEqual([PROVIDER]);
  });

  it("isn't shown without a flow that uses it, without a flow at all, or for a flow that is kept", async () => {
    const uses = { "bindings.json": '{"guestsListId":"clist_theirs"}' };
    expect(codes(await review(base(), "skip"))).toEqual([]);
    expect(codes(await review(base().flow("ws-shared", "alerts"), "skip"))).toEqual([]);
    const leftOut = await review(base().flow("ws-shared", "invites", uses), "skip", {
      selectedEntityKeys: ["contactList:clist_theirs"],
    });
    expect(codes(leftOut)).toEqual([]);
    mkdirSync(join(folderOf("ws-shared"), "flows", "invites"), { recursive: true });
    writeFileSync(join(folderOf("ws-shared"), "flows", "invites", "FLOW.md"), flowText("invites", "ours"));
    expect(codes(await review(base().flow("ws-shared", "invites", uses), "skip"))).toEqual([]);
  });

  it("is shown when the list itself is left out, and when a flow's files can't be searched", async () => {
    const uses = { "bindings.json": '{"guestsListId":"clist_theirs"}' };
    const listLeftOut = await review(base().flow("ws-shared", "invites", uses), "skip", {
      selectedEntityKeys: ["flow:ws-shared::invites"],
    });
    expect(codes(listLeftOut)).toEqual([LIST]);
    const tooLarge = base().flow("ws-shared", "big", { "data.txt": "x".repeat(16 * 1024 * 1024 + 1) });
    expect(codes(await review(tooLarge, "skip"))).toEqual([LIST, PROVIDER]);
  });

  it("says a provider gets a new id when a provider of another workspace has its own, and leaves that one alone", async () => {
    addWorkspace("ws-other");
    addProvider("flow_provider_taken", "ws-other", "news");
    const before = getFlowProvider("flow_provider_taken");
    const alerts = makeProviderId("ws-shared", "alerts");
    const backup = (files: Record<string, string>) =>
      new Backup()
        .workspace("ws-shared")
        .provider("flow_provider_taken", "ws-shared", "alerts")
        .flow("ws-shared", "watch", files);
    expect(codes(await review(backup({}), "overwrite"))).toEqual([]);

    const reviewed = await review(backup({ "manifest.json": '{"providerId":"flow_provider_taken"}' }), "overwrite");
    expect(actionOf(reviewed, "flowProvider:flow_provider_taken")).toBe("new");
    expect(plannedOf(reviewed, "flowProvider:flow_provider_taken")).toEqual({ operation: "create", targetId: alerts });
    expect(codes(reviewed)).toEqual([{ code: "flow_provider_new_id", sourceName: "alerts", blocking: false }]);
    await apply(reviewed);

    expect(getFlowProvider("flow_provider_taken")).toEqual(before);
    expect(getFlowProvider(alerts)).toMatchObject({ workspaceId: "ws-shared", name: "alerts", state: "draft" });
  });

  it("knows whether the flows that use it were ever built", async () => {
    const uses = { "bindings.json": '{"guestsListId":"clist_theirs"}' };
    const neverBuilt = async (backup: Backup) => (await review(backup, "skip")).plan.warnings.map((w) => w.neverBuilt);
    const written = () => base().flow("ws-shared", "invites", uses);
    expect(await neverBuilt(written())).toEqual([true]);
    expect(await neverBuilt(written().flow("ws-shared", "reminders", uses).built("ws-shared", "reminders"))).toEqual([
      undefined,
    ]);
  });

  it("isn't shown for a list that is here under the same id", async () => {
    updateContactList("clist_ours", { name: "Other" });
    createContactList({ id: "clist_theirs", name: "Event guests" });
    const backup = base().flow("ws-shared", "invites", { "bindings.json": '{"guestsListId":"clist_theirs"}' });
    expect(codes(await review(backup, "skip"))).toEqual([]);
  });
});
