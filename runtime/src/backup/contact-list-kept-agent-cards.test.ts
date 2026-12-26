/**
 * Importing the Main contact list with "Overwrite with the backup" keeps the
 * card of every agent here the backup has no card for, and still replaces
 * people's contacts; a full restore replaces the list whole. The first group
 * runs a real export and import; the second hands the list's applier the
 * bundle its packer wrote. Real stores on disk, in a temporary directory.
 */
import fs, { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findA2aSharedAvatar, removeA2aSharedAvatar } from "../a2a/profile/avatar-store.js";
import { agentDeletionTombstonePath, agentFilePath } from "../config/agent-files.js";
import { readAgentCardName } from "../flowdown/runtime/agent-card-names.js";
import { setAgentCardPicture } from "../flowdown/runtime/agent-card-picture.js";
import { deleteAgentCard, ensureAgentCard } from "../flowdown/runtime/agent-card.js";
import { contactAvatarKey } from "../flowdown/runtime/contact-avatar-key.js";
import { addChannel, createContact, getContact, updateContact } from "../flowdown/runtime/contacts.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  orchestrationDataDir,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { linkEntity } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { contactListApplier } from "./apply-knowledge.js";
import type { ApplyContext } from "./apply-types.js";
import { startExport } from "./export.js";
import { applyImport, type ApplyImportOptions, previewImport } from "./import-run.js";
import { createImportRecord, importStagingDir, onPartUploaded } from "./import-staging.js";
import type { ManifestEntity, Selection } from "./manifest.js";
import { flowArchiveSegment } from "./pack-flows.js";
import { contactListPacker } from "./pack-knowledge.js";
import { type ExportRecord, getImport } from "./registry.js";
import { RestoreHoldCollector } from "./restore-hold.js";
import type { ZipPartWriter } from "./zip-stream.js";

const MAIN_LIST = "list_main";

let tmp: string;
let staging: string;

function registerAgents(...agents: Array<{ id: string; name?: string; identity?: { emoji: string } }>): void {
  const list = agents.map((agent) => ({ ...agent, workspace: join(tmp, "agents-work", agent.id) }));
  for (const { workspace } of list) {
    mkdirSync(workspace, { recursive: true });
  }
  writeFileSync(join(tmp, "state", "1p.json"), JSON.stringify({ agents: { list } }));
}

async function solid(color: string): Promise<Buffer> {
  const sharp = (await import("sharp")).default;
  return await sharp({ create: { width: 64, height: 64, channels: 3, background: color } })
    .png()
    .toBuffer();
}

function storedPicture(contactId: string): Buffer | null {
  const found = findA2aSharedAvatar(contactAvatarKey(contactId));
  return found ? readFileSync(found.filePath) : null;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "kept-agent-cards-"));
  staging = join(tmp, "staging");
  mkdirSync(join(tmp, "state"), { recursive: true });
  vi.stubEnv("PLAYER_ONE_STATE_DIR", join(tmp, "state"));
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", join(tmp, "state", "1p.json"));
  vi.stubEnv("PLAYER_ONE_DISABLE_CONFIG_CACHE", "1");
  vi.stubEnv("WORKSPACE_BASE_PATH", join(tmp, "workspaces"));
  setOrchestrationDbPathForTests(join(tmp, "data", "orchestration.db"));
  setPlayerOneDbPathForTests(join(tmp, "data", "1p.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

describe("a backup imported over the Main list", () => {
  // A project's export takes only what is linked to the project.
  beforeEach(() => {
    linkEntity("agent", "writer", DEFAULT_PROJECT_ID);
    linkEntity("contact_list", MAIN_LIST, DEFAULT_PROJECT_ID);
  });

  function runExport(selection: Selection): Promise<ExportRecord> {
    return new Promise((resolve, reject) => {
      startExport({
        selection,
        scope: { kind: "project", projectId: DEFAULT_PROJECT_ID },
        flags: { includeDependencies: false, includeWorkspaceFiles: false, includeSecrets: false, skipOnError: false },
        actor: "tester",
        platformVersion: "test",
        onComplete: (record) =>
          record.status === "ready" ? resolve(record) : reject(new Error(record.error ?? "export failed")),
      });
    });
  }

  async function importOver(
    record: ExportRecord,
    keys: string[],
    options: ApplyImportOptions = {},
    id = createImportRecord("tester").id,
  ): Promise<void> {
    const from = join(orchestrationDataDir(), "backups", "exports", record.id);
    for (const part of readdirSync(from).filter((name) => name.startsWith("export-") && name.endsWith(".zip"))) {
      const to = join(importStagingDir(id), part);
      copyFileSync(join(from, part), to);
      await onPartUploaded(id, to, part);
    }
    await previewImport(id);
    await applyImport(
      id,
      { perEntity: Object.fromEntries(keys.map((key) => [key, "overwrite" as const])), missingDeps: "abort" },
      options,
    );
  }

  /** Every contact and channel of the Main list, and every stored picture, as they are. */
  function everything(): unknown {
    const db = getOrchestrationDb();
    const dir = join(tmp, "state", "a2a", "shared-avatars");
    return {
      contacts: db.prepare("SELECT * FROM contacts WHERE listId = ? ORDER BY id").all(MAIN_LIST),
      channels: db.prepare("SELECT * FROM contact_channels WHERE listId = ? ORDER BY id").all(MAIN_LIST),
      pictures: readdirSync(dir)
        .toSorted()
        .map((name) => [name, readFileSync(join(dir, name)).toString("base64")]),
    };
  }

  it("keeps the name, emoji and picture of an agent made since, and replaces people and the agents it has", async () => {
    registerAgents({ id: "writer" });
    const writer = ensureAgentCard({ agentId: "writer", name: "Wren" });
    const ada = createContact({ displayName: "Ada", kind: "customer" });
    const backup = await runExport({ agents: ["writer"], contactLists: [MAIN_LIST] });

    registerAgents({ id: "writer" }, { id: "scout" });
    const scout = ensureAgentCard({ agentId: "scout", name: "Skye", emoji: "🔭" });
    expect(
      (await setAgentCardPicture({ agentId: "scout", bytes: await solid("#16a34a"), source: "operator" })).ok,
    ).toBe(true);
    const before = getContact(scout.id);
    const picture = storedPicture(scout.id);
    updateContact(writer.id, { displayName: "Renamed since" });
    updateContact(ada.id, { displayName: "Changed since" });
    const since = createContact({ displayName: "Bo", kind: "customer" });

    await importOver(backup, ["agent:writer", `contactList:${MAIN_LIST}`]);

    expect(getContact(scout.id)).toEqual(before);
    expect(readAgentCardName("scout")).toMatchObject({ contactId: scout.id, name: "Skye", emoji: "🔭" });
    expect(readAgentCardName("scout")?.avatarRef).toBe(before?.avatarRef);
    expect(picture).not.toBeNull();
    expect(storedPicture(scout.id)?.equals(picture!)).toBe(true);
    // Everyone else is as the backup has them.
    expect(readAgentCardName("writer")).toMatchObject({ contactId: writer.id, name: "Wren" });
    expect(getContact(ada.id)?.displayName).toBe("Ada");
    expect(getContact(since.id)).toBeNull();
  });

  it("brings an agent that is not here with the list's card, and leaves no picture of another", async () => {
    registerAgents({ id: "writer" });
    const writer = ensureAgentCard({ agentId: "writer", name: "Wren" });
    expect(
      (await setAgentCardPicture({ agentId: "writer", bytes: await solid("#4f46e5"), source: "operator" })).ok,
    ).toBe(true);
    const backup = await runExport({ agents: ["writer"], contactLists: [MAIN_LIST] });
    registerAgents({ id: "scout" });
    getOrchestrationDb().prepare("DELETE FROM contacts WHERE id = ?").run(writer.id);
    await removeA2aSharedAvatar(contactAvatarKey(writer.id));

    await importOver(backup, [`contactList:${MAIN_LIST}`]);

    expect(readAgentCardName("writer")).toMatchObject({ contactId: writer.id, name: "Wren" });
    const pictures = readdirSync(join(tmp, "state", "a2a", "shared-avatars"));
    expect(pictures).toEqual([`${contactAvatarKey(writer.id)}.webp`]);
  });

  it("from before agents had cards: agents here keep theirs, and the agent it brings is named from its registration", async () => {
    registerAgents({ id: "writer", name: "Wren" });
    const ada = createContact({ displayName: "Ada", kind: "customer" });
    expect(readAgentCardName("writer")).toBeUndefined();
    const backup = await runExport({ agents: ["writer"], contactLists: [MAIN_LIST] });

    registerAgents({ id: "scout" });
    const scout = ensureAgentCard({ agentId: "scout", name: "Skye" });
    updateContact(ada.id, { displayName: "Changed since" });

    await importOver(backup, [`contactList:${MAIN_LIST}`]);

    expect(readAgentCardName("scout")).toMatchObject({ contactId: scout.id, name: "Skye" });
    expect(readAgentCardName("writer")?.name).toBe("Wren");
    expect(getContact(ada.id)?.displayName).toBe("Ada");
  });

  it("from before agents had cards, over an agent here: its card stays, with what its pack brings", async () => {
    registerAgents({ id: "writer", name: "Wren", identity: { emoji: "✍️" } });
    const backup = await runExport({ agents: ["writer"], contactLists: [MAIN_LIST] });

    const writer = ensureAgentCard({ agentId: "writer", name: "Named since", emoji: "🔭" });
    await setAgentCardPicture({ agentId: "writer", bytes: await solid("#4f46e5"), source: "operator" });
    const picture = storedPicture(writer.id);

    await importOver(backup, ["agent:writer", `contactList:${MAIN_LIST}`]);

    expect(readAgentCardName("writer")).toMatchObject({ contactId: writer.id, name: "Wren", emoji: "✍️" });
    // The pack has no picture, so the card's own stays.
    expect(readAgentCardName("writer")?.avatarRef).toContain(contactAvatarKey(writer.id));
    expect(picture).not.toBeNull();
    expect(storedPicture(writer.id)?.equals(picture!)).toBe(true);
  });

  it("that fails after the list was written leaves every contact, card and picture as it was", async () => {
    registerAgents({ id: "writer" });
    const writer = ensureAgentCard({ agentId: "writer", name: "Wren" });
    await setAgentCardPicture({ agentId: "writer", bytes: await solid("#4f46e5"), source: "operator" });
    const ada = createContact({ displayName: "Ada", kind: "team", isPrimary: true });
    const backup = await runExport({ agents: ["writer"], contactLists: [MAIN_LIST] });

    registerAgents({ id: "writer" }, { id: "scout" });
    getOrchestrationDb().prepare("DELETE FROM contacts WHERE id = ?").run(ada.id);
    updateContact(writer.id, { displayName: "Renamed since" });
    await setAgentCardPicture({ agentId: "writer", bytes: await solid("#dc2626"), source: "operator" });
    const scout = ensureAgentCard({ agentId: "scout", name: "Skye" });
    await setAgentCardPicture({ agentId: "scout", bytes: await solid("#16a34a"), source: "operator" });
    updateContact(scout.id, { isPrimary: true });
    const since = createContact({ displayName: "Bo", kind: "customer" });
    const before = everything();

    const { id } = createImportRecord("tester");
    const failing = importOver(
      backup,
      ["agent:writer", `contactList:${MAIN_LIST}`],
      {
        onProgress: (done) => {
          if (done < 2) {
            return;
          }
          // The agent and the list are written by now.
          expect(readAgentCardName("writer")?.name).toBe("Wren");
          expect(getContact(since.id)).toBeNull();
          expect(getContact(ada.id)?.isPrimary).toBe(true);
          expect(getContact(scout.id)?.isPrimary).toBe(false);
          throw new Error("a later item failed");
        },
      },
      id,
    );
    await expect(failing).rejects.toThrow("a later item failed");

    // "failed", not "needs_attention": every undo worked.
    expect(getImport(id)?.status).toBe("failed");
    expect(everything()).toEqual(before);
  });
});

describe("which cards stay", () => {
  async function packMain(): Promise<ManifestEntity> {
    const writer = {
      openPartNumber: 1,
      async append(name: string, data: Buffer | string) {
        const target = join(staging, ...name.split("/"));
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, data);
      },
    };
    return await contactListPacker.pack(MAIN_LIST, {
      writer: writer as unknown as ZipPartWriter,
      includeSecrets: false,
      includeWorkspaceFiles: false,
      includeAgentSkills: false,
    });
  }

  function editBundle(edit: (bundle: { contacts: Array<Record<string, unknown>> }) => void): void {
    const file = join(staging, "contactLists", flowArchiveSegment(MAIN_LIST), "bundle.json");
    const bundle = JSON.parse(readFileSync(file, "utf8")) as { contacts: Array<Record<string, unknown>> };
    edit(bundle);
    writeFileSync(file, JSON.stringify(bundle));
  }

  async function overwriteMain(entity: ManifestEntity, extra: Partial<ApplyContext> = {}): Promise<void> {
    await contactListApplier.apply(entity, {
      stagingDir: staging,
      resolution: "overwrite",
      includeSecrets: false,
      ...extra,
    });
  }

  it("a full restore replaces the list whole, agents' cards with it", async () => {
    registerAgents({ id: "scout" });
    const entity = await packMain();
    ensureAgentCard({ agentId: "scout", name: "Skye" });

    await overwriteMain(entity, { hold: new RestoreHoldCollector() });

    expect(readAgentCardName("scout")).toBeUndefined();
  });

  it("the card of an agent that is no longer here goes, as any contact the backup lacks", async () => {
    registerAgents({ id: "scout" });
    const entity = await packMain();
    ensureAgentCard({ agentId: "scout", name: "Skye" });
    const gone = ensureAgentCard({ agentId: "gone", name: "Gale" });

    await overwriteMain(entity);

    expect(readAgentCardName("scout")?.name).toBe("Skye");
    expect(getContact(gone.id)).toBeNull();
  });

  it("an agent whose registration cannot be read counts as here", async () => {
    registerAgents({ id: "scout" });
    const entity = await packMain();
    ensureAgentCard({ agentId: "damaged", name: "Dara" });
    ensureAgentCard({ agentId: "scout", name: "Skye" });
    mkdirSync(dirname(agentFilePath("damaged")), { recursive: true });
    writeFileSync(agentFilePath("damaged"), "{ not json");

    await overwriteMain(entity);
    expect(readAgentCardName("damaged")?.name).toBe("Dara");

    writeFileSync(join(tmp, "state", "1p.json"), "{ not json");
    await overwriteMain(entity);
    expect(readAgentCardName("damaged")?.name).toBe("Dara");
    expect(readAgentCardName("scout")?.name).toBe("Skye");
  });

  describe("with each agent's registration in its own file, as an instance runs", () => {
    beforeEach(() => {
      vi.stubEnv("PLAYER_ONE_AGENT_FILES", "only");
    });

    function writeAgentFile(id: string, text = JSON.stringify({ schemaVersion: 1, agent: { id } })): void {
      mkdirSync(dirname(agentFilePath(id)), { recursive: true });
      writeFileSync(agentFilePath(id), text);
    }

    it("keeps the card of a good file and of a damaged one, and not of an agent without one", async () => {
      registerAgents();
      const entity = await packMain();
      writeAgentFile("scout");
      writeAgentFile("damaged", "{ not json");
      mkdirSync(dirname(agentDeletionTombstonePath("gone")), { recursive: true });
      writeFileSync(agentDeletionTombstonePath("gone"), "");
      for (const agentId of ["scout", "damaged", "gone"]) {
        ensureAgentCard({ agentId, name: `Card of ${agentId}` });
      }

      await overwriteMain(entity);

      expect(readAgentCardName("scout")?.name).toBe("Card of scout");
      expect(readAgentCardName("damaged")?.name).toBe("Card of damaged");
      expect(readAgentCardName("gone")).toBeUndefined();
    });

    it.each(["the agent's folder", "the folder of all agents"])(
      "keeps the card when %s cannot be entered",
      async (which) => {
        registerAgents();
        const entity = await packMain();
        ensureAgentCard({ agentId: "scout", name: "Skye" });
        // Nothing on disk at the file's path, which is what `existsSync` would say of a folder it cannot enter.
        const folder = dirname(agentFilePath("scout"));
        mkdirSync(folder, { recursive: true });
        const closed = which === "the agent's folder" ? agentFilePath("scout") : dirname(folder);
        const stat = fs.statSync;
        vi.spyOn(fs, "statSync").mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
          if (String(target).startsWith(closed)) {
            throw Object.assign(new Error(`EACCES: permission denied, stat '${String(target)}'`), { code: "EACCES" });
          }
          return stat(target, options);
        }) as typeof fs.statSync);

        await overwriteMain(entity);

        expect(readAgentCardName("scout")?.name).toBe("Skye");
      },
    );
  });

  it("reads a stored link in canonical form, whichever way it is spelled", async () => {
    registerAgents({ id: "scout" });
    const entity = await packMain();
    const scout = ensureAgentCard({ agentId: "scout", name: "Skye" });
    getOrchestrationDb().prepare("UPDATE contact_channels SET address = 'Scout' WHERE contactId = ?").run(scout.id);

    await overwriteMain(entity);

    expect(getContact(scout.id)?.displayName).toBe("Skye");
  });

  it("keeps its handle and gives up the primary place and an address the backup's contact has", async () => {
    registerAgents({ id: "scout" });
    const ada = createContact({ displayName: "Ada", kind: "team", isPrimary: true });
    addChannel({ contactId: ada.id, channel: "email", address: "shared@example.com" });
    const entity = await packMain();
    getOrchestrationDb().prepare("DELETE FROM contacts WHERE id = ?").run(ada.id);
    const scout = ensureAgentCard({ agentId: "scout", name: "Skye" });
    updateContact(scout.id, { isPrimary: true });
    addChannel({ contactId: scout.id, channel: "email", address: "shared@example.com" });
    editBundle((bundle) => {
      bundle.contacts.find((row) => row.id === ada.id)!.handle = scout.handle;
    });

    await overwriteMain(entity);

    expect(readAgentCardName("scout")).toMatchObject({ contactId: scout.id, name: "Skye" });
    expect(getContact(scout.id)).toMatchObject({ handle: scout.handle, isPrimary: false });
    expect(getContact(ada.id)).toMatchObject({ displayName: "Ada", isPrimary: true });
    expect(getContact(ada.id)?.handle).not.toBe(scout.handle);
    const holders = getOrchestrationDb()
      .prepare("SELECT contactId FROM contact_channels WHERE channel = 'email' AND address = 'shared@example.com'")
      .all();
    expect(holders).toEqual([{ contactId: ada.id }]);
  });

  it("stays the primary when the backup brings no other of its kind", async () => {
    registerAgents({ id: "scout" });
    createContact({ displayName: "Ada", kind: "customer", isPrimary: true });
    const entity = await packMain();
    const scout = ensureAgentCard({ agentId: "scout", name: "Skye" });
    updateContact(scout.id, { isPrimary: true });

    await overwriteMain(entity);

    expect(getContact(scout.id)?.isPrimary).toBe(true);
  });

  it("an agent imported under another id leaves the card of the agent that has its old id here", async () => {
    registerAgents({ id: "writer" }, { id: "scribe" });
    const writer = ensureAgentCard({ agentId: "writer", name: "Wren" });
    const entity = await packMain();
    updateContact(writer.id, { displayName: "Renamed since" });

    await overwriteMain(entity, { entityIdMap: { "agent:writer": "scribe" } });

    expect(readAgentCardName("writer")).toMatchObject({ contactId: writer.id, name: "Renamed since" });
    expect(readAgentCardName("scribe")?.name).toBe("Wren");
    expect(readAgentCardName("scribe")?.contactId).not.toBe(writer.id);
  });

  it("a link to a contact that is no agent's card does not count as one, and takes no agent's link", async () => {
    registerAgents({ id: "scout" });
    const scout = ensureAgentCard({ agentId: "scout", name: "Skye" });
    const ada = createContact({ displayName: "Ada", kind: "customer" });
    const entity = await packMain();
    editBundle((bundle) => {
      bundle.contacts.find((row) => row.id === scout.id)!.isAgent = 0;
      bundle.contacts.find((row) => row.id === ada.id)!.mergedInto = "elsewhere";
    });

    await overwriteMain(entity);
    expect(readAgentCardName("scout")).toMatchObject({ contactId: scout.id, name: "Skye" });

    deleteAgentCard("scout");
    const again = ensureAgentCard({ agentId: "scout", name: "Skye again" });
    editBundle((bundle) => {
      bundle.contacts.find((row) => row.id === ada.id)!.mergedInto = again.id;
    });
    await overwriteMain(entity);
    // Not merged into the card that stays: the contact is a contact again.
    expect(getContact(ada.id)).toMatchObject({ id: ada.id, displayName: "Ada" });
    expect(readAgentCardName("scout")).toMatchObject({ contactId: again.id, name: "Skye again" });
  });
});
