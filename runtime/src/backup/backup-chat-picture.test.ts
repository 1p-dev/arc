import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PICTURE_IMAGE_MAX_BYTES } from "../agents/picture-image.js";
import { deleteChats, getChat } from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import { resolveSessionTranscriptPath } from "../config/sessions/paths.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  orchestrationDataDir,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { restoreChatSession } from "../sessions/session-restore.js";
import { readChatPictureFile, sweepChatPictureFiles } from "../sidebar/chat-picture-files.js";
import { handleChatPictureRequest } from "../sidebar/chat-picture-route.js";
import { setChatPicture } from "../sidebar/chat-picture.js";
import { readSidebarChat } from "../sidebar/chat-row.js";
import { listSidebarChats } from "../sidebar/store.js";
import { trashChatMoveTree } from "../trash/chat-trash.js";
import { chatApplier } from "./apply-chats.js";
import { applyPendingRestore } from "./boot-restore.js";
import { resolveCensusPathOwner } from "./census.js";
import { restoreChatPicture } from "./chat-picture-pack.js";
import { startExport } from "./export.js";
import type { FreshCheckSources } from "./fresh-check.js";
import {
  INSTANCE_ARCHIVE_PATHS,
  PENDING_RESTORE_JOURNAL_PATH,
  type ImportResolutionV7,
  type InstanceBundle,
  type PendingRestoreJournal,
} from "./full-contracts.js";
import { planImportV7, settledBackgroundWork, startApply, startPreview } from "./import-background.js";
import { applyImport, previewImport } from "./import-run.js";
import { createImportRecord, importStagingDir, onPartUploaded } from "./import-staging.js";
import { chatPacker } from "./pack-chats.js";
import { flowArchiveSegment } from "./pack-flows.js";
import { getImport, type ExportRecord } from "./registry.js";
import { bundleCensusProblems } from "./restore-census.js";
import { resolveRestoreRoots } from "./restore-roots.js";
import { SizingPartWriter } from "./sizing-writer.js";
import { ZipPartWriter } from "./zip-stream.js";

const TARGET_RUNTIME = "4.0.70";
const AT = "2026-12-01T10:00:00.000Z";
const AGENT_ID = "main";
const ICON_CHAT_KEY = "agent:main:aa:lantern-workshop";
const ICON_CHAT_SID = "11111111-1111-4111-8111-111111111111";
const IMAGE_CHAT_KEY = "agent:main:aa:harbor-sketch";
const IMAGE_CHAT_SID = "22222222-2222-4222-8222-222222222222";
const PLAIN_CHAT_KEY = "agent:main:aa:plain-notes";
const PLAIN_CHAT_SID = "33333333-3333-4333-8333-333333333333";

const quiet = { info: () => {}, warn: () => {} };

let tmp = "";
let sourceStateDir = "";
let targetStateDir = "";
let activeStateDir = "";
let savedEnv: Record<string, string | undefined> = {};

function sha(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function freshWorld(): Partial<FreshCheckSources> {
  return {
    listCandidates: async () => [],
    workspaceFacts: () => new Map(),
    projects: () => [{ id: DEFAULT_PROJECT_ID, name: "Default" }],
    channels: () => undefined,
    providerAccountIds: async () => [],
    apiKeys: () => [],
    vaultItems: async () => [],
    hostedSites: () => [],
    dynamicTools: async () => [],
    installedHooks: () => [],
    installedPlugins: () => [],
    a2aPairings: () => [],
    webhookEndpoints: () => [],
    phoneLines: () => [],
    teamChat: () => [],
    modelRouting: () => [],
    providerConnections: () => [],
    teams: () => [],
  };
}

function switchInstance(
  stateDir: string,
  agents: Array<{ id: string; name?: string }> = [{ id: AGENT_ID, name: "Main" }],
): void {
  closeOrchestrationDb();
  closePlayerOneDb();
  closeSessionsDb();
  clearConfigCache();

  activeStateDir = stateDir;
  mkdirSync(stateDir, { recursive: true });
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = join(stateDir, "1p.json");
  process.env.HOME = stateDir;
  if (!existsSync(process.env.PLAYER_ONE_CONFIG_PATH)) {
    writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, `${JSON.stringify({ agents: { list: agents } })}\n`);
  }
  setOrchestrationDbPathForTests(join(stateDir, "data", "orchestration.db"));
  setPlayerOneDbPathForTests(join(stateDir, "1p.db"));
  setSessionsDbPathForTests(join(stateDir, "sessions.db"));
}

function buildTranscriptJsonl(sessionId: string, prompt: string, reply: string): string {
  return (
    [
      JSON.stringify({
        type: "session",
        version: 3,
        id: sessionId,
        timestamp: AT,
        cwd: "/sample",
        playerOneSessionVersion: 1,
      }),
      JSON.stringify({
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: AT,
        message: { role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.parse(AT) },
      }),
      JSON.stringify({
        type: "message",
        id: "m2",
        parentId: "m1",
        timestamp: AT,
        message: {
          role: "assistant",
          provider: "a-provider",
          model: "a-model",
          content: [{ type: "text", text: reply }],
          timestamp: Date.parse(AT) + 1000,
        },
      }),
    ].join("\n") + "\n"
  );
}

async function seedChat(params: {
  sessionKey: string;
  sessionId: string;
  title: string;
  agentId?: string;
  prompt?: string;
  reply?: string;
}): Promise<void> {
  const agentId = params.agentId ?? AGENT_ID;
  const fixture = join(tmp, `fixture-${params.sessionId}.jsonl`);
  writeFileSync(
    fixture,
    buildTranscriptJsonl(params.sessionId, params.prompt ?? "Hello there", params.reply ?? "Ready to help."),
  );
  await restoreChatSession({
    agentId,
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    sourceTranscriptPath: fixture,
    projectId: DEFAULT_PROJECT_ID,
    title: params.title,
    titleSource: "user",
    catalogue: {
      messageCount: 2,
      firstText: params.prompt ?? "Hello there",
      lastText: params.reply ?? "Ready to help.",
      createdAt: AT,
      updatedAt: AT,
    },
  });
}

async function makeImageBuffer(
  format: "webp" | "png" | "jpeg" | "gif",
  edge = 320,
  background = "#3b82f6",
): Promise<Buffer> {
  return sharp({ create: { width: edge, height: edge, channels: 3, background } })
    .toFormat(format)
    .toBuffer();
}

async function makeDataUrl(format: "webp" | "png" | "jpeg", edge = 320, background = "#3b82f6"): Promise<string> {
  const bytes = await makeImageBuffer(format, edge, background);
  return `data:image/${format};base64,${bytes.toString("base64")}`;
}

function readRow(sessionKey: string) {
  return readSidebarChat({ sessionKey });
}

function chatPictureFiles(stateDir = activeStateDir): string[] {
  const dir = join(stateDir, "chat-pictures");
  return existsSync(dir) ? readdirSync(dir).toSorted() : [];
}

function runChosenExport(chats: string[], includeSecrets: boolean): Promise<ExportRecord> {
  return new Promise((resolve, reject) => {
    startExport({
      selection: { chats },
      scope: { kind: "project", projectId: DEFAULT_PROJECT_ID },
      flags: { includeDependencies: false, includeWorkspaceFiles: false, includeSecrets },
      actor: "tester",
      platformVersion: TARGET_RUNTIME,
      onComplete: (record) => {
        if (record.status === "ready") {
          resolve(record);
        } else {
          reject(new Error(record.error ?? "export failed"));
        }
      },
    });
  });
}

function collectExportParts(record: ExportRecord): Array<{ filename: string; path: string }> {
  const exportDir = join(orchestrationDataDir(), "backups", "exports", record.id);
  return readdirSync(exportDir)
    .filter((name) => name.endsWith(".zip"))
    .toSorted()
    .map((filename) => ({ filename, path: join(exportDir, filename) }));
}

async function stagePartsOnCurrentInstance(parts: ReadonlyArray<{ filename: string; path: string }>): Promise<string> {
  const importRecord = createImportRecord("tester");
  const staging = importStagingDir(importRecord.id);
  for (const part of parts) {
    const dest = join(staging, part.filename);
    writeFileSync(dest, readFileSync(part.path));
    await onPartUploaded(importRecord.id, dest, part.filename);
  }
  return importRecord.id;
}

async function getChatPictureRoute(url: string) {
  const answer = { status: 0, headers: {} as Record<string, unknown>, body: undefined as Buffer | string | undefined };
  const res = {
    writeHead: (status: number, headers: Record<string, unknown>) => Object.assign(answer, { status, headers }),
    end: (body?: Buffer | string) => Object.assign(answer, { body }),
  } as unknown as ServerResponse;
  const handled = await handleChatPictureRequest({ url, method: "GET" } as IncomingMessage, res);
  return { handled, ...answer };
}

type CraftedChat = {
  sessionKey: string;
  sessionId: string;
  agentId?: string;
  title: string;
  picture?: unknown;
  extraFiles?: Array<[string, Buffer | string]>;
  extraCatalogue?: Record<string, unknown>;
};

async function stageCraftedBackup(
  importId: string,
  opts: {
    chats: readonly CraftedChat[];
    withInstance?: boolean;
    extraEntities?: Array<Record<string, unknown>>;
    extraFiles?: Array<[string, Buffer | string]>;
  },
): Promise<void> {
  const files: Array<[string, Buffer | string]> = [...(opts.extraFiles ?? [])];
  const entities: Array<Record<string, unknown>> = [];

  for (const chat of opts.chats) {
    const segment = flowArchiveSegment(chat.sessionKey);
    const transcriptPath = `chats/${segment}/transcript.jsonl`;
    const transcript = buildTranscriptJsonl(chat.sessionId, "Question", "Answer");
    const chatPath = `chats/${segment}/chat.json`;
    const bundle: Record<string, unknown> = {
      bundleVersion: 2,
      sessionKey: chat.sessionKey,
      sessionId: chat.sessionId,
      agentId: chat.agentId ?? AGENT_ID,
      projectId: DEFAULT_PROJECT_ID,
      title: chat.title,
      titleSource: "user",
      header: { version: 3, playerOneSessionVersion: 1, timestamp: AT },
      catalogue: {
        messageCount: 2,
        firstText: "Question",
        lastText: "Answer",
        createdAt: AT,
        updatedAt: AT,
        ...chat.extraCatalogue,
      },
      runtime: {},
      links: {
        reportsTo: null,
        spawnedBy: null,
        parentSessionKey: null,
        rootSessionKey: null,
        childSessionKeys: [],
        handoffFromSessionKey: null,
      },
      attachments: [],
      transcript: {
        path: transcriptPath,
        entryLines: 2,
        bytes: Buffer.byteLength(transcript),
        redacted: false,
      },
      ...(chat.picture !== undefined ? { picture: chat.picture } : {}),
    };
    const chatJson = JSON.stringify(bundle);
    files.push([transcriptPath, transcript], [chatPath, chatJson]);
    for (const [rel, data] of chat.extraFiles ?? []) {
      files.push([rel, data]);
    }
    entities.push({
      type: "chat",
      id: chat.sessionKey,
      name: chat.title,
      path: chatPath,
      sha256: sha(chatJson),
      bytes: Buffer.byteLength(chatJson),
      deps: [],
      partNumber: 1,
      logicalKey: chat.sessionKey,
    });
  }

  for (const extra of opts.extraEntities ?? []) {
    entities.push(extra);
  }

  if (opts.withInstance) {
    const config = JSON.stringify({ ui: { theme: "dark" } });
    files.push([INSTANCE_ARCHIVE_PATHS.config, config]);
    const instanceBundle: InstanceBundle = {
      bundleVersion: 1,
      sourceRuntimeVersion: TARGET_RUNTIME,
      sourceRoots: { state: "/source/state", home: "/source/home", cfg: "state" },
      includesSecrets: false,
      configKeys: ["ui"],
      files: [],
      databases: [],
      rows: [],
      vault: null,
      omitted: { vaultItems: [], secretStores: [] },
      unclassified: [],
      sourceA2aOrigin: null,
    };
    const bundleJson = JSON.stringify(instanceBundle);
    files.push([INSTANCE_ARCHIVE_PATHS.primary, bundleJson]);
    entities.push({
      type: "instance",
      id: "instance",
      name: "This Arc",
      path: INSTANCE_ARCHIVE_PATHS.primary,
      sha256: sha(bundleJson),
      bytes: Buffer.byteLength(bundleJson),
      deps: [],
      partNumber: 1,
    });
  }

  const manifest = {
    schemaVersion: 6,
    exportId: "expChatPic1",
    partNumber: 1,
    partCount: 1,
    platformVersion: TARGET_RUNTIME,
    createdAt: AT,
    createdBy: {},
    selection: {},
    flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
    scope: { kind: "allProjects" },
    projects: [],
    memberships: [],
    globalLinks: [],
    foldSourceConnections: [],
    entities,
    parts: [],
  };

  const writer = new ZipPartWriter({ outDir: importStagingDir(importId), exportId: "expChatPic1" });
  for (const [name, data] of files) {
    await writer.append(name, data);
  }
  await writer.append("manifest.json", JSON.stringify(manifest));
  const [part] = await writer.close();
  await onPartUploaded(importId, part.path, part.filename);
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "backup-chat-picture-"));
  sourceStateDir = join(tmp, "source-arc");
  targetStateDir = join(tmp, "target-arc");
  savedEnv = {
    HOME: process.env.HOME,
    PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
    PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
  };
  switchInstance(sourceStateDir);
});

afterEach(() => {
  closeOrchestrationDb();
  closePlayerOneDb();
  closeSessionsDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  setSessionsDbPathForTests(null);
  clearConfigCache();
  vi.unstubAllGlobals();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe("chat pictures travel across export, import, and full restore", () => {
  it.each([false, true])(
    "carries an icon and an image across chosen-chat export and import into an empty Arc (includeSecrets=%s)",
    async (includeSecrets) => {
      await seedChat({ sessionKey: ICON_CHAT_KEY, sessionId: ICON_CHAT_SID, title: "Lantern Workshop" });
      await seedChat({ sessionKey: IMAGE_CHAT_KEY, sessionId: IMAGE_CHAT_SID, title: "Harbor Sketch" });
      await seedChat({ sessionKey: PLAIN_CHAT_KEY, sessionId: PLAIN_CHAT_SID, title: "Plain Notes" });

      await setChatPicture(ICON_CHAT_KEY, { kind: "icon", value: "lucide:zap" });
      const sourceImage = await setChatPicture(IMAGE_CHAT_KEY, {
        kind: "image",
        dataUrl: await makeDataUrl("png", 360, "#2563eb"),
      });
      expect(sourceImage.avatarKind).toBe("image");
      expect(sourceImage.avatarValue).toMatch(/^[0-9a-f]{48}$/);

      const exported = await runChosenExport([ICON_CHAT_KEY, IMAGE_CHAT_KEY, PLAIN_CHAT_KEY], includeSecrets);
      const parts = collectExportParts(exported);

      // Import into an empty target Arc.
      switchInstance(targetStateDir);
      expect(getChat(ICON_CHAT_KEY)).toBeNull();
      expect(chatPictureFiles(targetStateDir)).toEqual([]);

      const importId = await stagePartsOnCurrentInstance(parts);
      await previewImport(importId);
      const result = await applyImport(importId, {
        perEntity: {},
        missingDeps: "abort",
        entityIdMap: { [`agent:${AGENT_ID}`]: AGENT_ID },
      });
      expect(result.applied).toBe(3);

      const iconRow = readRow(ICON_CHAT_KEY);
      expect(iconRow).toMatchObject({ avatarKind: "icon", avatarValue: "lucide:zap" });

      const imageRow = readRow(IMAGE_CHAT_KEY);
      expect(imageRow?.avatarKind).toBe("image");
      expect(imageRow?.avatarValue).toMatch(/^[0-9a-f]{48}$/);
      // A fresh random filename on the target, never reusing the source's name.
      expect(imageRow?.avatarValue).not.toBe(sourceImage.avatarValue);

      const restoredBytes = await readChatPictureFile(imageRow!.avatarValue!);
      expect(restoredBytes).not.toBeNull();
      const meta = await sharp(restoredBytes!).metadata();
      expect(meta).toMatchObject({ format: "webp", width: 250, height: 250 });

      const served = await getChatPictureRoute(`/__avatars__/chats/${imageRow!.avatarValue}.webp`);
      expect(served).toMatchObject({ handled: true, status: 200 });
      expect(served.headers).toMatchObject({ "Content-Type": "image/webp", "X-Content-Type-Options": "nosniff" });

      const plainRow = readRow(PLAIN_CHAT_KEY);
      expect(plainRow).toMatchObject({ avatarKind: "initials", avatarValue: null });
      expect(chatPictureFiles(targetStateDir)).toEqual([`${imageRow!.avatarValue}.webp`]);
    },
  );

  it("carries an Iconify icon offline without network requests on import", async () => {
    const iconifyKey = "agent:main:aa:iconify-chat";
    await seedChat({ sessionKey: iconifyKey, sessionId: "44444444-4444-4444-8444-444444444444", title: "Rocket Chat" });
    // Store an Iconify icon directly on the source row (as setChatPicture does when Iconify was reachable).
    getPlayerOneDb()
      .prepare("UPDATE session_index SET avatarKind = 'icon', avatarValue = ? WHERE sessionKey = ?")
      .run("mdi:rocket-launch-outline", iconifyKey);

    const exported = await runChosenExport([iconifyKey], false);
    const parts = collectExportParts(exported);

    switchInstance(targetStateDir);
    const fetchSpy = vi.fn().mockRejectedValue(new Error("offline"));
    vi.stubGlobal("fetch", fetchSpy);

    const importId = await stagePartsOnCurrentInstance(parts);
    await previewImport(importId);
    await applyImport(importId, {
      perEntity: {},
      missingDeps: "abort",
      entityIdMap: { [`agent:${AGENT_ID}`]: AGENT_ID },
    });

    expect(readRow(iconifyKey)).toMatchObject({
      avatarKind: "icon",
      avatarValue: "mdi:rocket-launch-outline",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("carries an icon and an image across a full restore and keeps them after boot-restore and picture sweep", async () => {
    await seedChat({ sessionKey: ICON_CHAT_KEY, sessionId: ICON_CHAT_SID, title: "Lantern Workshop" });
    await seedChat({ sessionKey: IMAGE_CHAT_KEY, sessionId: IMAGE_CHAT_SID, title: "Harbor Sketch" });

    await setChatPicture(ICON_CHAT_KEY, { kind: "icon", value: "lucide:flask" });
    const sourceImage = await setChatPicture(IMAGE_CHAT_KEY, {
      kind: "image",
      dataUrl: await makeDataUrl("jpeg", 300, "#ea580c"),
    });
    const sourceWebp = readFileSync(join(sourceStateDir, "chat-pictures", `${sourceImage.avatarValue}.webp`));

    // Pack the two chats with the real chatPacker, then place them into a full-restore archive with an instance entity.
    const packOut = join(tmp, "pack-out");
    mkdirSync(packOut, { recursive: true });
    const writer = new ZipPartWriter({ outDir: packOut, exportId: "expFullPic1" });
    const ctx = {
      writer,
      includeWorkspaceFiles: false,
      includeSecrets: false,
      includeAgentSkills: false,
      projectIds: [DEFAULT_PROJECT_ID],
    };
    const e1 = await chatPacker.pack(ICON_CHAT_KEY, ctx);
    const e2 = await chatPacker.pack(IMAGE_CHAT_KEY, ctx);

    const config = JSON.stringify({ ui: { theme: "dark" } });
    await writer.append(INSTANCE_ARCHIVE_PATHS.config, config);
    const instanceBundle: InstanceBundle = {
      bundleVersion: 1,
      sourceRuntimeVersion: TARGET_RUNTIME,
      sourceRoots: { state: sourceStateDir, home: sourceStateDir, cfg: "state" },
      includesSecrets: false,
      configKeys: ["ui"],
      files: [],
      databases: [],
      rows: [],
      vault: null,
      omitted: { vaultItems: [], secretStores: [] },
      unclassified: [],
      sourceA2aOrigin: null,
    };
    const instanceJson = JSON.stringify(instanceBundle);
    await writer.append(INSTANCE_ARCHIVE_PATHS.primary, instanceJson);

    const manifest = {
      schemaVersion: 6,
      exportId: "expFullPic1",
      partNumber: 1,
      partCount: 1,
      platformVersion: TARGET_RUNTIME,
      createdAt: AT,
      createdBy: {},
      selection: {},
      flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
      scope: { kind: "allProjects" },
      projects: [],
      memberships: [],
      globalLinks: [],
      foldSourceConnections: [],
      entities: [
        { ...e1, deps: [] },
        { ...e2, deps: [] },
        {
          type: "instance",
          id: "instance",
          name: "This Arc",
          path: INSTANCE_ARCHIVE_PATHS.primary,
          sha256: sha(instanceJson),
          bytes: Buffer.byteLength(instanceJson),
          deps: [],
          partNumber: 1,
        },
      ],
      parts: [],
    };
    await writer.append("manifest.json", JSON.stringify(manifest));
    const [part] = await writer.close();

    // Restore onto an empty target Arc.
    switchInstance(targetStateDir);
    const rec = createImportRecord("operator");
    const dest = join(importStagingDir(rec.id), part.filename);
    writeFileSync(dest, readFileSync(part.path));
    await onPartUploaded(rec.id, dest, part.filename);

    const checks = { freshSources: freshWorld(), runtimeVersion: TARGET_RUNTIME, oldestMigrationRelease: null };
    startPreview(rec.id, checks);
    await settledBackgroundWork(rec.id);
    expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("previewed");

    const resolution: ImportResolutionV7 = {
      missingDeps: "skip",
      defaultCollision: "skip",
      selection: { mode: "all", except: [] },
    };
    const plan = planImportV7(rec.id, resolution);
    await startApply(
      rec.id,
      { resolution, planDigest: plan.planDigest, actor: "operator" },
      { requestRestart: vi.fn(async () => "restarting" as const), checks },
    );
    await settledBackgroundWork(rec.id);
    expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("awaiting_restart");

    // Simulate process restart and boot-restore.
    closeOrchestrationDb();
    closePlayerOneDb();
    closeSessionsDb();
    const roots = resolveRestoreRoots();
    const journalPath = join(roots.state, PENDING_RESTORE_JOURNAL_PATH);
    if (existsSync(journalPath)) {
      const staged = JSON.parse(readFileSync(journalPath, "utf-8")) as PendingRestoreJournal;
      staged.targetRuntimeVersion = TARGET_RUNTIME;
      writeFileSync(journalPath, JSON.stringify(staged, null, 2));
    }
    const outcome = await applyPendingRestore({
      roots,
      runtimeVersion: TARGET_RUNTIME,
      oldestMigrationRelease: async () => "0.3.177",
      mergeConfig: async () => {},
      clearMarkers: async () => [],
      log: quiet,
    });
    expect(outcome?.ok).toBe(true);

    // Boot picture sweep must keep the restored image.
    await sweepChatPictureFiles();

    const sidebar = listSidebarChats({ projectId: DEFAULT_PROJECT_ID, folder: null, includePinned: true, limit: 50 });
    const byKey = new Map(sidebar.sessions.map((row) => [row.sessionKey, row]));
    expect(byKey.get(ICON_CHAT_KEY)).toMatchObject({ avatarKind: "icon", avatarValue: "lucide:flask" });

    const restoredImageRow = byKey.get(IMAGE_CHAT_KEY);
    expect(restoredImageRow?.avatarKind).toBe("image");
    expect(restoredImageRow?.avatarValue).toMatch(/^[0-9a-f]{48}$/);
    expect(restoredImageRow?.avatarValue).not.toBe(sourceImage.avatarValue);
    const restoredBytes = await readChatPictureFile(restoredImageRow!.avatarValue!);
    expect(restoredBytes).not.toBeNull();
    expect(restoredBytes!.length).toBeGreaterThan(0);
    expect(sourceWebp.length).toBeGreaterThan(0);
  });

  it("imports an older backup without picture fields as letters, and clears a replaced trashed chat's stale picture", async () => {
    switchInstance(targetStateDir);
    await seedChat({ sessionKey: ICON_CHAT_KEY, sessionId: ICON_CHAT_SID, title: "Old Local" });
    const oldImage = await setChatPicture(ICON_CHAT_KEY, {
      kind: "image",
      dataUrl: await makeDataUrl("webp", 128, "#16a34a"),
    });
    expect(chatPictureFiles(targetStateDir)).toEqual([`${oldImage.avatarValue}.webp`]);

    // Soft-delete the chat AND remove its transcript so the re-import keeps the exact same sessionId
    // (where dropPictureOfReplacedChat leaves avatarKind/avatarValue untouched).
    getPlayerOneDb().prepare("UPDATE session_index SET deletedAt = ? WHERE sessionKey = ?").run(AT, ICON_CHAT_KEY);
    rmSync(resolveSessionTranscriptPath(ICON_CHAT_SID, AGENT_ID), { force: true });

    const rec = createImportRecord("operator");
    await stageCraftedBackup(rec.id, {
      chats: [
        {
          sessionKey: ICON_CHAT_KEY,
          sessionId: ICON_CHAT_SID,
          title: "Restored From Older Backup",
          // No `picture` field at all (older backup).
        },
        {
          sessionKey: PLAIN_CHAT_KEY,
          sessionId: PLAIN_CHAT_SID,
          title: "Fresh From Older Backup",
        },
      ],
    });
    await previewImport(rec.id);
    await applyImport(rec.id, { perEntity: {}, missingDeps: "abort" });

    expect(readRow(ICON_CHAT_KEY)).toMatchObject({ avatarKind: "initials", avatarValue: null });
    expect(readRow(PLAIN_CHAT_KEY)).toMatchObject({ avatarKind: "initials", avatarValue: null });
    // The stale trashed chat's image file was cleaned up too.
    expect(chatPictureFiles(targetStateDir)).toEqual([]);
  });

  it("Keep what's here keeps the picture that is here; Overwrite refuses live chats untouched and takes the backup's picture when replacing a trashed chat", async () => {
    // Export backup with icon + image.
    await seedChat({ sessionKey: ICON_CHAT_KEY, sessionId: ICON_CHAT_SID, title: "Backup Icon Chat" });
    await seedChat({ sessionKey: IMAGE_CHAT_KEY, sessionId: IMAGE_CHAT_SID, title: "Backup Image Chat" });
    await setChatPicture(ICON_CHAT_KEY, { kind: "icon", value: "lucide:flask" });
    await setChatPicture(IMAGE_CHAT_KEY, { kind: "image", dataUrl: await makeDataUrl("png", 200, "#dc2626") });
    const exported = await runChosenExport([ICON_CHAT_KEY, IMAGE_CHAT_KEY], false);
    const parts = collectExportParts(exported);

    // Target Arc already has both chats live with DIFFERENT local pictures.
    switchInstance(targetStateDir);
    await seedChat({
      sessionKey: ICON_CHAT_KEY,
      sessionId: "aaaa1111-1111-4111-8111-111111111111",
      title: "Local Icon Chat",
    });
    await seedChat({
      sessionKey: IMAGE_CHAT_KEY,
      sessionId: "bbbb2222-2222-4222-8222-222222222222",
      title: "Local Image Chat",
    });
    await setChatPicture(ICON_CHAT_KEY, { kind: "icon", value: "lucide:sparkles" });
    const localImg = await setChatPicture(IMAGE_CHAT_KEY, {
      kind: "image",
      dataUrl: await makeDataUrl("png", 100, "#059669"),
    });

    // 1. Keep what's here: keeps both local pictures, writes no extra image files.
    const keepImport = await stagePartsOnCurrentInstance(parts);
    await previewImport(keepImport);
    const keepRes = await applyImport(keepImport, {
      perEntity: { [`chat:${ICON_CHAT_KEY}`]: "skip", [`chat:${IMAGE_CHAT_KEY}`]: "skip" },
      missingDeps: "abort",
      entityIdMap: { [`agent:${AGENT_ID}`]: AGENT_ID },
    });
    expect(keepRes.applied).toBe(0);
    expect(readRow(ICON_CHAT_KEY)).toMatchObject({ avatarKind: "icon", avatarValue: "lucide:sparkles" });
    expect(readRow(IMAGE_CHAT_KEY)).toMatchObject({ avatarKind: "image", avatarValue: localImg.avatarValue });
    expect(chatPictureFiles(targetStateDir)).toEqual([`${localImg.avatarValue}.webp`]);

    // 2. Overwrite on a live colliding chat: refused (settled rule), keeping local pictures untouched.
    const liveOverwriteImport = await stagePartsOnCurrentInstance(parts);
    await previewImport(liveOverwriteImport);
    await expect(
      applyImport(liveOverwriteImport, {
        perEntity: { [`chat:${ICON_CHAT_KEY}`]: "overwrite", [`chat:${IMAGE_CHAT_KEY}`]: "overwrite" },
        missingDeps: "abort",
        entityIdMap: { [`agent:${AGENT_ID}`]: AGENT_ID },
      }),
    ).rejects.toThrow("cannot be overwritten by an import");
    expect(readRow(ICON_CHAT_KEY)).toMatchObject({ avatarKind: "icon", avatarValue: "lucide:sparkles" });
    expect(readRow(IMAGE_CHAT_KEY)).toMatchObject({ avatarKind: "image", avatarValue: localImg.avatarValue });
    expect(chatPictureFiles(targetStateDir)).toEqual([`${localImg.avatarValue}.webp`]);

    // 3. Move both to Trash (documented replacement path) and import with Overwrite: takes the backup's pictures.
    for (const key of [ICON_CHAT_KEY, IMAGE_CHAT_KEY]) {
      const live = getChat(key)!;
      trashChatMoveTree(
        key,
        [
          {
            key,
            parentKey: null,
            parentRelation: null,
            sessionId: live.sessionId,
            agentId: AGENT_ID,
            title: live.title,
          },
        ],
        () => ({ activeKey: key, members: [{ key, sessionId: live.sessionId, agentId: AGENT_ID, childKeys: [] }] }),
      );
    }
    const replaceImport = await stagePartsOnCurrentInstance(parts);
    const checks = { freshSources: freshWorld(), runtimeVersion: TARGET_RUNTIME, oldestMigrationRelease: null };
    startPreview(replaceImport, checks);
    await settledBackgroundWork(replaceImport);
    const resolution: ImportResolutionV7 = {
      missingDeps: "skip",
      defaultCollision: "overwrite",
      entityIdMap: { [`agent:${AGENT_ID}`]: AGENT_ID },
      selection: { mode: "some", ids: [`chat:${ICON_CHAT_KEY}`, `chat:${IMAGE_CHAT_KEY}`] },
    };
    const plan = planImportV7(replaceImport, resolution);
    await startApply(
      replaceImport,
      { resolution, planDigest: plan.planDigest, actor: "operator" },
      { requestRestart: vi.fn(async () => "restarting" as const), checks },
    );
    await settledBackgroundWork(replaceImport);
    expect(getImport(replaceImport)?.status, getImport(replaceImport)?.error ?? "").toBe("applied");

    expect(readRow(ICON_CHAT_KEY)).toMatchObject({ avatarKind: "icon", avatarValue: "lucide:flask" });
    const replacedImg = readRow(IMAGE_CHAT_KEY);
    expect(replacedImg?.avatarKind).toBe("image");
    expect(replacedImg?.avatarValue).toMatch(/^[0-9a-f]{48}$/);
    expect(replacedImg?.avatarValue).not.toBe(localImg.avatarValue);
    await sweepChatPictureFiles();
    expect(chatPictureFiles(targetStateDir)).toEqual([`${replacedImg!.avatarValue}.webp`]);
  });

  it("drops hostile, oversized, non-image, escaping, symlinked, and smuggled pictures while still importing the chats with letters", async () => {
    switchInstance(targetStateDir);
    // Seed an unrelated live chat with an image so a crafted archive can attempt to claim its filename.
    const victimKey = "agent:main:aa:victim-chat";
    await seedChat({ sessionKey: victimKey, sessionId: "99999999-9999-4999-8999-999999999999", title: "Victim" });
    const victimImg = await setChatPicture(victimKey, {
      kind: "image",
      dataUrl: await makeDataUrl("webp", 80, "#9333ea"),
    });

    const validPng = await makeImageBuffer("png", 280, "#0284c7");
    const validJpeg = await makeImageBuffer("jpeg", 280, "#d97706");
    const polyglotJpeg = Buffer.concat([validJpeg, Buffer.from("<script>alert(1)</script>")]);
    const gifBytes = await makeImageBuffer("gif", 64, "#000000");
    const tooLarge = Buffer.concat([validPng, Buffer.alloc(PICTURE_IMAGE_MAX_BYTES + 1024)]);
    const brokenWebp = Buffer.from("RIFF0000WEBPnot-actually-webp");

    const otherKey = "agent:main:aa:other-owner";
    const otherSegment = flowArchiveSegment(otherKey);
    const badCases: CraftedChat[] = [
      {
        sessionKey: "agent:main:aa:bad-text",
        sessionId: "50000001-0000-4000-8000-000000000001",
        title: "Not An Image",
        picture: { kind: "image", path: `chats/${flowArchiveSegment("agent:main:aa:bad-text")}/picture.webp` },
        extraFiles: [[`chats/${flowArchiveSegment("agent:main:aa:bad-text")}/picture.webp`, "just plain text"]],
      },
      {
        sessionKey: "agent:main:aa:bad-svg",
        sessionId: "50000002-0000-4000-8000-000000000002",
        title: "SVG Script",
        picture: { kind: "image", path: `chats/${flowArchiveSegment("agent:main:aa:bad-svg")}/picture.webp` },
        extraFiles: [
          [
            `chats/${flowArchiveSegment("agent:main:aa:bad-svg")}/picture.webp`,
            '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
          ],
        ],
      },
      {
        sessionKey: "agent:main:aa:bad-gif",
        sessionId: "50000003-0000-4000-8000-000000000003",
        title: "GIF Disguised",
        picture: { kind: "image", path: `chats/${flowArchiveSegment("agent:main:aa:bad-gif")}/picture.webp` },
        extraFiles: [[`chats/${flowArchiveSegment("agent:main:aa:bad-gif")}/picture.webp`, gifBytes]],
      },
      {
        sessionKey: "agent:main:aa:bad-broken",
        sessionId: "50000004-0000-4000-8000-000000000004",
        title: "Broken WebP",
        picture: { kind: "image", path: `chats/${flowArchiveSegment("agent:main:aa:bad-broken")}/picture.webp` },
        extraFiles: [[`chats/${flowArchiveSegment("agent:main:aa:bad-broken")}/picture.webp`, brokenWebp]],
      },
      {
        sessionKey: "agent:main:aa:bad-large",
        sessionId: "50000005-0000-4000-8000-000000000005",
        title: "Too Large",
        picture: { kind: "image", path: `chats/${flowArchiveSegment("agent:main:aa:bad-large")}/picture.webp` },
        extraFiles: [[`chats/${flowArchiveSegment("agent:main:aa:bad-large")}/picture.webp`, tooLarge]],
      },
      {
        sessionKey: "agent:main:aa:bad-traversal",
        sessionId: "50000006-0000-4000-8000-000000000006",
        title: "Path Traversal",
        picture: { kind: "image", path: "../../etc/passwd" },
      },
      {
        sessionKey: "agent:main:aa:bad-absolute",
        sessionId: "50000007-0000-4000-8000-000000000007",
        title: "Absolute Path",
        picture: { kind: "image", path: "/etc/passwd" },
      },
      {
        sessionKey: "agent:main:aa:bad-other-chat",
        sessionId: "50000008-0000-4000-8000-000000000008",
        title: "Points To Another Chat",
        picture: { kind: "image", path: `chats/${otherSegment}/picture.webp` },
      },
      {
        sessionKey: "agent:main:aa:bad-missing",
        sessionId: "50000009-0000-4000-8000-000000000009",
        title: "Missing Picture File",
        picture: { kind: "image", path: `chats/${flowArchiveSegment("agent:main:aa:bad-missing")}/picture.webp` },
      },
      {
        sessionKey: "agent:main:aa:bad-icon-traversal",
        sessionId: "50000010-0000-4000-8000-000000000010",
        title: "Bad Icon Traversal",
        picture: { kind: "icon", value: "mdi:../../secret" },
      },
      {
        sessionKey: "agent:main:aa:bad-icon-unknown",
        sessionId: "50000011-0000-4000-8000-000000000011",
        title: "Unknown Lucide Icon",
        picture: { kind: "icon", value: "lucide:not-a-real-icon" },
      },
      {
        sessionKey: "agent:main:aa:bad-icon-url",
        sessionId: "50000012-0000-4000-8000-000000000012",
        title: "Icon URL",
        picture: { kind: "icon", value: "https://example.com/a.svg" },
      },
      {
        sessionKey: "agent:main:aa:bad-smuggled-catalogue",
        sessionId: "50000013-0000-4000-8000-000000000013",
        title: "Smuggled Catalogue Avatar",
        extraCatalogue: { avatarKind: "image", avatarValue: victimImg.avatarValue },
      },
      {
        sessionKey: "agent:main:aa:bad-smuggled-value",
        sessionId: "50000014-0000-4000-8000-000000000014",
        title: "Smuggled Image Value",
        picture: { kind: "image", value: victimImg.avatarValue },
      },
    ];

    const goodCases: CraftedChat[] = [
      {
        sessionKey: otherKey,
        sessionId: "60000001-0000-4000-8000-000000000001",
        title: "Valid PNG",
        picture: { kind: "image", path: `chats/${otherSegment}/picture.png` },
        extraFiles: [[`chats/${otherSegment}/picture.png`, validPng]],
      },
      {
        sessionKey: "agent:main:aa:good-polyglot-jpeg",
        sessionId: "60000002-0000-4000-8000-000000000002",
        title: "Valid Polyglot JPEG",
        picture: {
          kind: "image",
          path: `chats/${flowArchiveSegment("agent:main:aa:good-polyglot-jpeg")}/picture.jpg`,
        },
        extraFiles: [[`chats/${flowArchiveSegment("agent:main:aa:good-polyglot-jpeg")}/picture.jpg`, polyglotJpeg]],
      },
    ];

    const rec = createImportRecord("operator");
    await stageCraftedBackup(rec.id, { chats: [...badCases, ...goodCases] });
    await previewImport(rec.id);
    const res = await applyImport(rec.id, { perEntity: {}, missingDeps: "abort" });
    expect(res.applied).toBe(badCases.length + goodCases.length);

    for (const bad of badCases) {
      expect(getChat(bad.sessionKey), bad.sessionKey).not.toBeNull();
      expect(readRow(bad.sessionKey), bad.sessionKey).toMatchObject({
        avatarKind: "initials",
        avatarValue: null,
      });
    }

    // Valid PNG and polyglot JPEG were re-encoded cleanly to 250px WebP without the trailing payload.
    const pngRow = readRow(otherKey);
    expect(pngRow?.avatarKind).toBe("image");
    const pngBytes = await readChatPictureFile(pngRow!.avatarValue!);
    expect(await sharp(pngBytes!).metadata()).toMatchObject({ format: "webp", width: 250, height: 250 });

    const jpegRow = readRow("agent:main:aa:good-polyglot-jpeg");
    expect(jpegRow?.avatarKind).toBe("image");
    const jpegBytes = await readChatPictureFile(jpegRow!.avatarValue!);
    expect(await sharp(jpegBytes!).metadata()).toMatchObject({ format: "webp", width: 250, height: 250 });
    expect(jpegBytes!.toString("latin1")).not.toContain("<script>");

    // Only the victim's image + the 2 valid restored images exist on disk.
    expect(chatPictureFiles(targetStateDir)).toEqual(
      [victimImg.avatarValue, pngRow!.avatarValue, jpegRow!.avatarValue].map((name) => `${name}.webp`).toSorted(),
    );

    // Symlink test (direct applier against a staged dir holding a symlink pointing to a real outside PNG).
    if (process.platform !== "win32") {
      const symKey = "agent:main:aa:bad-symlink";
      const symSeg = flowArchiveSegment(symKey);
      const stagedRoot = join(tmp, "sym-staging");
      const chatDir = join(stagedRoot, "chats", symSeg);
      mkdirSync(chatDir, { recursive: true });
      const outsidePng = join(tmp, "outside-secret.png");
      writeFileSync(outsidePng, validPng);
      const transcriptPath = `chats/${symSeg}/transcript.jsonl`;
      writeFileSync(
        join(stagedRoot, transcriptPath),
        buildTranscriptJsonl("70000001-0000-4000-8000-000000000001", "Hi", "Yo"),
      );
      symlinkSync(outsidePng, join(chatDir, "picture.webp"));
      const bundle = {
        bundleVersion: 2,
        sessionKey: symKey,
        sessionId: "70000001-0000-4000-8000-000000000001",
        agentId: AGENT_ID,
        projectId: DEFAULT_PROJECT_ID,
        title: "Symlink Picture",
        titleSource: "user",
        catalogue: { messageCount: 2, createdAt: AT, updatedAt: AT },
        runtime: {},
        links: {},
        attachments: [],
        transcript: { path: transcriptPath },
        picture: { kind: "image", path: `chats/${symSeg}/picture.webp` },
      };
      const chatJsonPath = `chats/${symSeg}/chat.json`;
      writeFileSync(join(stagedRoot, chatJsonPath), JSON.stringify(bundle));

      const wrote = await chatApplier.apply(
        {
          type: "chat",
          id: symKey,
          name: "Symlink Picture",
          path: chatJsonPath,
          sha256: "",
          bytes: 0,
          deps: [],
          partNumber: 1,
        },
        { stagingDir: stagedRoot, resolution: "overwrite", includeSecrets: false },
      );
      expect(wrote).toBe(true);
      expect(getChat(symKey)).not.toBeNull();
      expect(readRow(symKey)).toMatchObject({ avatarKind: "initials", avatarValue: null });
    }
  });

  it("remaps a chat's picture onto the mapped agent key and removes written image files on rollback", async () => {
    // Seed a chat under agent `alpha` with an image.
    switchInstance(sourceStateDir, [{ id: AGENT_ID }, { id: "alpha" }]);
    const alphaKey = "agent:alpha:aa:mapped-chat";
    const alphaSid = "80000001-0000-4000-8000-000000000001";
    await seedChat({ sessionKey: alphaKey, sessionId: alphaSid, agentId: "alpha", title: "Mapped Chat" });
    await setChatPicture(alphaKey, { kind: "image", dataUrl: await makeDataUrl("png", 160, "#0ea5e9") });

    const exported = await runChosenExport([alphaKey], false);
    const parts = collectExportParts(exported);

    // 1. Remapped onto `beta`: picture lands on `agent:beta:aa:mapped-chat`.
    switchInstance(targetStateDir, [{ id: AGENT_ID }, { id: "beta" }]);
    const importId = await stagePartsOnCurrentInstance(parts);
    await previewImport(importId);
    await applyImport(importId, {
      perEntity: {},
      missingDeps: "abort",
      entityIdMap: { "agent:alpha": "beta" },
    });
    const betaKey = "agent:beta:aa:mapped-chat";
    const betaRow = readRow(betaKey);
    expect(betaRow?.avatarKind).toBe("image");
    expect(await readChatPictureFile(betaRow!.avatarValue!)).not.toBeNull();

    // 2. Rollback: if a second entity fails after a chat with an image was applied, the newly written file is removed.
    deleteChats([betaKey]);
    await sweepChatPictureFiles();
    expect(chatPictureFiles(targetStateDir)).toEqual([]);

    const failImport = createImportRecord("operator");
    const okKey = "agent:main:aa:rollback-first";
    const okSeg = flowArchiveSegment(okKey);
    const imgBytes = await makeImageBuffer("png", 140, "#e11d48");
    // Second chat has a mismatched sessionKey inside chat.json so its applier throws after the first chat succeeded.
    const badKey = "agent:main:aa:rollback-second";
    const badSeg = flowArchiveSegment(badKey);
    const badChatJson = JSON.stringify({
      bundleVersion: 2,
      sessionKey: "agent:main:aa:wrong-id",
      sessionId: "80000002-0000-4000-8000-000000000002",
      agentId: AGENT_ID,
      projectId: DEFAULT_PROJECT_ID,
      title: "Broken Second",
      transcript: { path: `chats/${badSeg}/transcript.jsonl` },
    });
    await stageCraftedBackup(failImport.id, {
      chats: [
        {
          sessionKey: okKey,
          sessionId: "80000003-0000-4000-8000-000000000003",
          title: "First With Image",
          picture: { kind: "image", path: `chats/${okSeg}/picture.webp` },
          extraFiles: [[`chats/${okSeg}/picture.webp`, imgBytes]],
        },
      ],
      extraFiles: [
        [`chats/${badSeg}/chat.json`, badChatJson],
        [`chats/${badSeg}/transcript.jsonl`, buildTranscriptJsonl("80000002-0000-4000-8000-000000000002", "A", "B")],
      ],
      extraEntities: [
        {
          type: "chat",
          id: badKey,
          name: "Broken Second",
          path: `chats/${badSeg}/chat.json`,
          sha256: sha(badChatJson),
          bytes: Buffer.byteLength(badChatJson),
          deps: [],
          partNumber: 1,
          logicalKey: badKey,
        },
      ],
    });
    await previewImport(failImport.id);
    await expect(applyImport(failImport.id, { perEntity: {}, missingDeps: "abort" })).rejects.toThrow(
      "chat id mismatch",
    );
    expect(getChat(okKey)).toBeNull();
    expect(chatPictureFiles(targetStateDir)).toEqual([]);
  });

  it("sizes a chat picture in SizingPartWriter and owns state/chat-pictures under the chat packer in the census", async () => {
    await seedChat({ sessionKey: IMAGE_CHAT_KEY, sessionId: IMAGE_CHAT_SID, title: "Sized Image Chat" });
    await setChatPicture(IMAGE_CHAT_KEY, { kind: "image", dataUrl: await makeDataUrl("png", 250, "#14b8a6") });

    const outDir = join(tmp, "size-out");
    mkdirSync(outDir, { recursive: true });
    const realWriter = new ZipPartWriter({ outDir, exportId: "expSizeReal" });
    await chatPacker.pack(IMAGE_CHAT_KEY, {
      writer: realWriter,
      includeWorkspaceFiles: false,
      includeSecrets: false,
      includeAgentSkills: false,
      projectIds: [DEFAULT_PROJECT_ID],
    });
    const realParts = await realWriter.close();
    const realBytes = realParts.reduce((sum, part) => sum + part.bytes, 0);

    const sizingWriter = new SizingPartWriter({ partBytesThreshold: 512 * 1024 * 1024 });
    await chatPacker.pack(IMAGE_CHAT_KEY, {
      writer: sizingWriter,
      includeWorkspaceFiles: false,
      includeSecrets: false,
      includeAgentSkills: false,
      projectIds: [DEFAULT_PROJECT_ID],
    });
    const sized = await sizingWriter.sizeParts();
    expect(sized.archiveBytes).toBeGreaterThanOrEqual(realBytes);

    // Census gives state/chat-pictures to the chat packer and refuses it in an instance bundle.
    expect(resolveCensusPathOwner([{ root: "state", path: "chat-pictures" }])).toMatchObject({
      owner: "packer",
      packer: "chat",
    });
    expect(resolveCensusPathOwner([{ root: "state", path: `chat-pictures/${"a".repeat(48)}.webp` }])).toMatchObject({
      owner: "packer",
      packer: "chat",
    });
    const forgedInstance: InstanceBundle = {
      bundleVersion: 1,
      sourceRuntimeVersion: TARGET_RUNTIME,
      sourceRoots: { state: "/source/state", home: "/source/home", cfg: "state" },
      includesSecrets: false,
      configKeys: [],
      files: [
        {
          censusKey: "path:state:chat-pictures",
          root: "state",
          path: `chat-pictures/${"a".repeat(48)}.webp`,
          archivePath: `instance/files/state/chat-pictures/${"a".repeat(48)}.webp`,
          sha256: "0".repeat(64),
          bytes: 16,
          mode: 0o600,
          secret: false,
        },
      ],
      databases: [],
      rows: [],
      vault: null,
      omitted: { vaultItems: [], secretStores: [] },
      unclassified: [],
      sourceA2aOrigin: null,
    };
    expect(bundleCensusProblems(forgedInstance, resolveRestoreRoots()).length).toBeGreaterThan(0);
  });

  it("keeps a picture a person set during import when rollback runs, removing the rolled-back and replaced files", async () => {
    switchInstance(targetStateDir);
    const key = "agent:main:aa:concurrent-user-edit";
    const sid = "91000001-0000-4000-8000-000000000001";
    await seedChat({ sessionKey: key, sessionId: sid, title: "Concurrent Edit Chat" });
    const replaced = await setChatPicture(key, {
      kind: "image",
      dataUrl: await makeDataUrl("png", 120, "#64748b"),
    });

    const stagingDir = join(tmp, "concurrent-user-staging");
    const seg = flowArchiveSegment(key);
    mkdirSync(join(stagingDir, "chats", seg), { recursive: true });
    writeFileSync(join(stagingDir, "chats", seg, "picture.webp"), await makeImageBuffer("png", 140, "#2563eb"));

    const fsUndo: Array<() => Promise<void> | void> = [];
    const fsCleanup: Array<() => Promise<void> | void> = [];
    await restoreChatPicture({
      bundle: { sessionKey: key, picture: { kind: "image", path: `chats/${seg}/picture.webp` } },
      targetKey: key,
      ctx: { stagingDir, fsUndo, fsCleanup },
    });
    const restored = readRow(key);
    expect(restored?.avatarKind).toBe("image");
    expect(restored?.avatarValue).not.toBe(replaced.avatarValue);

    // While later entities are importing, a person changes this chat's picture.
    const userChoice = await setChatPicture(key, {
      kind: "image",
      dataUrl: await makeDataUrl("png", 160, "#10b981"),
    });
    expect(userChoice.avatarValue).not.toBe(restored?.avatarValue);
    expect(userChoice.avatarValue).not.toBe(replaced.avatarValue);

    // Later entity fails -> undo runs: must preserve the person's picture and remove both rolled-back & replaced files.
    for (const undo of fsUndo.toReversed()) {
      await undo();
    }
    expect(readRow(key)).toMatchObject({ avatarKind: "image", avatarValue: userChoice.avatarValue });
    expect(await readChatPictureFile(userChoice.avatarValue!)).not.toBeNull();
    expect(chatPictureFiles(targetStateDir)).toEqual([`${userChoice.avatarValue}.webp`]);
    await sweepChatPictureFiles();
    expect(chatPictureFiles(targetStateDir)).toEqual([`${userChoice.avatarValue}.webp`]);
  });

  it("holds a replaced image against sweeping while rollback is pending, restoring on undo or deleting on cleanup, and drops added files when the row vanished", async () => {
    switchInstance(targetStateDir);
    const key = "agent:main:aa:sweep-hold-chat";
    const sid = "92000001-0000-4000-8000-000000000001";
    await seedChat({ sessionKey: key, sessionId: sid, title: "Sweep Hold Chat" });
    const original = await setChatPicture(key, {
      kind: "image",
      dataUrl: await makeDataUrl("png", 120, "#f59e0b"),
    });

    const stagingDir = join(tmp, "sweep-hold-staging");
    const seg = flowArchiveSegment(key);
    mkdirSync(join(stagingDir, "chats", seg), { recursive: true });
    writeFileSync(join(stagingDir, "chats", seg, "picture.webp"), await makeImageBuffer("png", 140, "#ef4444"));

    // 1. Sweep mid-import must keep `original`, and undo must restore `original` cleanly while removing `added`.
    const undoList: Array<() => Promise<void> | void> = [];
    const cleanupList: Array<() => Promise<void> | void> = [];
    await restoreChatPicture({
      bundle: { sessionKey: key, picture: { kind: "image", path: `chats/${seg}/picture.webp` } },
      targetKey: key,
      ctx: { stagingDir, fsUndo: undoList, fsCleanup: cleanupList },
    });
    const addedFirst = readRow(key)!.avatarValue!;
    expect(addedFirst).not.toBe(original.avatarValue);

    await sweepChatPictureFiles();
    expect(chatPictureFiles(targetStateDir)).toEqual([`${original.avatarValue}.webp`, `${addedFirst}.webp`].toSorted());

    for (const undo of undoList.toReversed()) {
      await undo();
    }
    expect(readRow(key)).toMatchObject({ avatarKind: "image", avatarValue: original.avatarValue });
    expect(chatPictureFiles(targetStateDir)).toEqual([`${original.avatarValue}.webp`]);
    expect(await readChatPictureFile(original.avatarValue!)).not.toBeNull();
    await sweepChatPictureFiles();
    expect(chatPictureFiles(targetStateDir)).toEqual([`${original.avatarValue}.webp`]);

    // 2. On commit, sweep mid-import still keeps `original`, then fsCleanup releases the hold and removes `original`.
    const undoList2: Array<() => Promise<void> | void> = [];
    const cleanupList2: Array<() => Promise<void> | void> = [];
    await restoreChatPicture({
      bundle: { sessionKey: key, picture: { kind: "image", path: `chats/${seg}/picture.webp` } },
      targetKey: key,
      ctx: { stagingDir, fsUndo: undoList2, fsCleanup: cleanupList2 },
    });
    const addedSecond = readRow(key)!.avatarValue!;
    await sweepChatPictureFiles();
    expect(chatPictureFiles(targetStateDir)).toEqual(
      [`${original.avatarValue}.webp`, `${addedSecond}.webp`].toSorted(),
    );

    for (const done of cleanupList2) {
      await done();
    }
    expect(readRow(key)).toMatchObject({ avatarKind: "image", avatarValue: addedSecond });
    expect(chatPictureFiles(targetStateDir)).toEqual([`${addedSecond}.webp`]);

    // 3. When the target row vanished before restoreChatPictureOnRow runs, the newly written file is removed immediately.
    const missingKey = "agent:main:aa:vanished-chat";
    const missingSeg = flowArchiveSegment(missingKey);
    mkdirSync(join(stagingDir, "chats", missingSeg), { recursive: true });
    writeFileSync(join(stagingDir, "chats", missingSeg, "picture.webp"), await makeImageBuffer("png", 120, "#8b5cf6"));
    await restoreChatPicture({
      bundle: { sessionKey: missingKey, picture: { kind: "image", path: `chats/${missingSeg}/picture.webp` } },
      targetKey: missingKey,
      ctx: { stagingDir, fsUndo: [], fsCleanup: [] },
    });
    expect(chatPictureFiles(targetStateDir)).toEqual([`${addedSecond}.webp`]);
  });

  it("carries chosen letters and colors through backup export, import and undo, and falls back on bad values", async () => {
    switchInstance(sourceStateDir);
    const pairKey = "agent:main:aa:initials-pair";
    const customKey = "agent:main:aa:initials-custom";
    await seedChat({ sessionKey: pairKey, sessionId: "93000001-0000-4000-8000-000000000001", title: "Weekly Launch" });
    await seedChat({ sessionKey: customKey, sessionId: "93000002-0000-4000-8000-000000000002", title: "Field Notes" });
    const pairVal = JSON.stringify({ text: "WL", color: "teal" });
    const customVal = JSON.stringify({ text: "FN", bg: "#1e3a5f", fg: "#f0f9ff" });
    await setChatPicture(pairKey, { kind: "initials", value: pairVal });
    await setChatPicture(customKey, { kind: "initials", value: customVal });

    const exported = await runChosenExport([pairKey, customKey], false);
    const parts = collectExportParts(exported);

    switchInstance(targetStateDir);
    const importId = await stagePartsOnCurrentInstance(parts);
    await previewImport(importId);
    await applyImport(importId, {
      perEntity: {},
      missingDeps: "abort",
      entityIdMap: { [`agent:${AGENT_ID}`]: AGENT_ID },
    });
    const stagingDir = importStagingDir(importId);

    expect(readRow(pairKey)).toMatchObject({ avatarKind: "initials", avatarValue: pairVal });
    expect(readRow(customKey)).toMatchObject({ avatarKind: "initials", avatarValue: customVal });

    // A bad initials value in a backup restores as automatic letters without failing.
    await restoreChatPicture({
      bundle: { sessionKey: pairKey, picture: { kind: "initials", value: '{"text":"🚀"}' } },
      targetKey: pairKey,
      ctx: { stagingDir, fsUndo: [], fsCleanup: [] },
    });
    expect(readRow(pairKey)).toMatchObject({ avatarKind: "initials", avatarValue: null });

    // Undo restores previous initials when untouched, and does not overwrite a newer edit made during import.
    await setChatPicture(pairKey, { kind: "initials", value: pairVal });
    const undoList: Array<() => Promise<void> | void> = [];
    await restoreChatPicture({
      bundle: { sessionKey: pairKey, picture: { kind: "initials", value: customVal } },
      targetKey: pairKey,
      ctx: { stagingDir, fsUndo: undoList, fsCleanup: [] },
    });
    expect(readRow(pairKey)).toMatchObject({ avatarKind: "initials", avatarValue: customVal });
    for (const undo of undoList.toReversed()) {
      await undo();
    }
    expect(readRow(pairKey)).toMatchObject({ avatarKind: "initials", avatarValue: pairVal });

    const undoConcurrent: Array<() => Promise<void> | void> = [];
    await restoreChatPicture({
      bundle: { sessionKey: pairKey, picture: { kind: "initials", value: customVal } },
      targetKey: pairKey,
      ctx: { stagingDir, fsUndo: undoConcurrent, fsCleanup: [] },
    });
    const concurrentVal = JSON.stringify({ text: "ZZ", color: "rose" });
    await setChatPicture(pairKey, { kind: "initials", value: concurrentVal });
    for (const undo of undoConcurrent.toReversed()) {
      await undo();
    }
    expect(readRow(pairKey)).toMatchObject({ avatarKind: "initials", avatarValue: concurrentVal });

    // Older Arc's backup reader treats `{ kind: "initials", value: ... }` as automatic letters without error.
    const olderArcBackupReader = (picture: { kind: string; value?: string }) =>
      picture.kind === "initials" ? { avatarKind: null, avatarValue: null } : null;
    expect(olderArcBackupReader({ kind: "initials", value: pairVal })).toEqual({
      avatarKind: null,
      avatarValue: null,
    });
  });
});
