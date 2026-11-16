// Chat export and import: the packer, the applier and the restore seam.
//
// The fixture is a real-shaped transcript (header, a user turn carrying an
// attachment manifest, an assistant turn, a tool result holding a token-shaped
// string, a model change, a thinking change, a compaction report and a closing
// user turn), because every one of those lines is something the packer must
// carry through untouched or deliberately rewrite.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb as closeDb,
  orchestrationDataDir as dataDir,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
  sqlParams,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { startExport } from "../../runtime/src/backup/export.js";
import type { ExportRecord } from "../../runtime/src/backup/registry.js";
import {
  applyImport,
  createImportRecord,
  importStagingDir,
  onPartUploaded,
  previewImport,
} from "../../runtime/src/backup/import.js";
import { importExtractDir } from "../../runtime/src/backup/import-staging.js";
import { extractStagedArchive } from "../helpers/backup-archive.js";
import { chatPacker, portableChatRuntime } from "../../runtime/src/backup/pack.js";
import { SizingPartWriter } from "../../runtime/src/backup/sizing-writer.js";
import { ZipPartWriter } from "../../runtime/src/backup/zip-stream.js";
import { rewriteSessionKeyAgent } from "../../runtime/src/backup/apply.js";
import { chatApplier, targetChatKey, type ChatBundle as AppliedChatBundle } from "../../runtime/src/backup/apply-chats.js";
import type { ChatBundle } from "../../runtime/src/backup/pack-chats.js";
import { flowArchiveSegment } from "../../runtime/src/backup/pack-flows.js";
import { deleteChats, getChat, getChatCatalogDb } from "../../runtime/src/chat-catalog/store.js";
import { trashChatMoveTree } from "../../runtime/src/trash/chat-trash.js";
import { getTrashItem } from "../../runtime/src/trash/store.js";
import { restoreChatSession } from "../../runtime/src/sessions/session-restore.js";
import { resolveSessionTranscriptPath } from "../../runtime/src/config/sessions/paths.js";
import { SessionStore } from "../../runtime/src/config/sessions/session-store.js";
import { sessionStorePathForAgent } from "../../runtime/src/sessions/session-restore.js";
import { DEFAULT_PROJECT_ID } from "player-one/plugin-sdk/projects";

const AGENT_ID = "main";
const SESSION_KEY = "agent:main:web:chat-export-sample";
const SOURCE_SESSION_ID = "11111111-2222-3333-4444-555555555555";
const SECRET_TOKEN = "sk-abcdefghijklmnopqrst"; // secret-scan-ok: test fixture literal
const FIXTURE = nodePath.join(__dirname, "..", "fixtures", "transcripts", "chat-export-sample.jsonl");

let directory = "";
let workspaceRoot = "";
let previousStateDir: string | undefined;
let previousConfigPath: string | undefined;

beforeEach(async () => {
  directory = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "backup-chat-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  process.env.PLAYER_ONE_CONFIG_PATH = nodePath.join(directory, "1p.json");
  // The chat depends on its agent, so the target has to have one: without it
  // every import is correctly refused with a missing dependency.
  nodeFs.writeFileSync(
    process.env.PLAYER_ONE_CONFIG_PATH,
    `${JSON.stringify({ agents: { list: [{ id: AGENT_ID, name: "Main" }] } })}\n`,
  );
  setDbPathForTests(nodePath.join(directory, "data", "orchestration.db"));
  setPlayerOneDbPathForTests(nodePath.join(directory, "1p.db"));

  workspaceRoot = nodePath.join(directory, "workspace-chat");
  nodeFs.mkdirSync(nodePath.join(workspaceRoot, "uploads"), { recursive: true });
  nodeFs.writeFileSync(nodePath.join(workspaceRoot, "uploads", "briefing.txt"), "the briefing bytes\n");
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    )
    .run(...sqlParams("workspace-chat", "chat", "Chat uploads", null, workspaceRoot, now, now));

  await seedChat();
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  for (const [name, value] of [
    ["PLAYER_ONE_STATE_DIR", previousStateDir],
    ["PLAYER_ONE_CONFIG_PATH", previousConfigPath],
  ] as const) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  nodeFs.rmSync(directory, { recursive: true, force: true });
});

/** Put the fixture chat on this instance through the restore seam itself. */
async function seedChat(): Promise<Awaited<ReturnType<typeof restoreChatSession>>> {
  return await restoreChatSession({
    agentId: AGENT_ID,
    sessionKey: SESSION_KEY,
    sessionId: SOURCE_SESSION_ID,
    sourceTranscriptPath: FIXTURE,
    projectId: DEFAULT_PROJECT_ID,
    title: "Briefing summary",
    titleSource: "user",
    cwd: workspaceRoot,
    runtime: {
      model: "claude-fable-5-1",
      modelProvider: "anthropic",
      thinkingLevel: "high",
      totalTokens: 138,
      // None of the following may reach an archive.
      execHost: "mai",
      execNode: "node-7",
      authProfileOverride: "anthropic-primary",
      lastAccountId: "telegram-account-1",
      cliSessionIds: { codex: "codex-session-9" },
      acp: {
        backend: "acpx",
        agent: "codex",
        runtimeSessionName: "codex-1",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
      origin: { label: "Web", provider: "web", surface: "chat", accountId: "telegram-account-1" },
    },
    catalogue: {
      messageCount: 5,
      isPinned: true,
      pinLabel: "briefing",
      kind: "web",
      model: "claude-fable-5-1",
      modelProvider: "anthropic",
      firstText: "Here is the recording, please summarise it.",
      lastText: "Thanks, that is what I needed.",
    },
  });
}

function runExport(
  includeSecrets: boolean,
  options: { chats?: string[]; includeDependencies?: boolean } = {},
): Promise<ExportRecord> {
  return new Promise((resolve, reject) => {
    startExport({
      selection: { chats: options.chats ?? [SESSION_KEY] },
      scope: { kind: "project", projectId: DEFAULT_PROJECT_ID },
      flags: { includeDependencies: options.includeDependencies ?? false, includeWorkspaceFiles: false, includeSecrets },
      actor: "tester",
      platformVersion: "test",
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

/** Copy the parts in and count them in, as an upload does. */
async function stageExport(record: ExportRecord): Promise<{ importId: string; staging: string }> {
  const exportDir = nodePath.join(dataDir(), "backups", "exports", record.id);
  const importRecord = createImportRecord("tester");
  const staging = importStagingDir(importRecord.id);
  for (const part of nodeFs.readdirSync(exportDir).filter((name) => name.endsWith(".zip"))) {
    const target = nodePath.join(staging, part);
    nodeFs.copyFileSync(nodePath.join(exportDir, part), target);
    await onPartUploaded(importRecord.id, target, part);
  }
  return { importId: importRecord.id, staging };
}

function bundleFrom(staging: string): { bundle: ChatBundle; dir: string } {
  const chatsDir = nodePath.join(staging, "chats");
  const segment = nodeFs.readdirSync(chatsDir)[0];
  const dir = nodePath.join(chatsDir, segment);
  return {
    bundle: JSON.parse(nodeFs.readFileSync(nodePath.join(dir, "chat.json"), "utf-8")) as ChatBundle,
    dir,
  };
}

/** Wipe every trace of the chat, as a fresh target instance would look. */
function wipeChat(): void {
  nodeFs.rmSync(resolveSessionTranscriptPath(SOURCE_SESSION_ID, AGENT_ID), { force: true });
  deleteChats([SESSION_KEY]);
}

describe("chat export and import", () => {
  it("seeds through the restore seam: transcript at the canon path, runtime row, catalogue row, project", async () => {
    const transcript = resolveSessionTranscriptPath(SOURCE_SESSION_ID, AGENT_ID);
    expect(nodeFs.existsSync(transcript)).toBe(true);

    const header = JSON.parse(nodeFs.readFileSync(transcript, "utf-8").split("\n")[0]) as Record<string, unknown>;
    expect(header.id).toBe(SOURCE_SESSION_ID);
    expect(header.cwd).toBe(workspaceRoot);
    expect(header.playerOneSessionVersion).toBe(1);

    const runtime = SessionStore.get(sessionStorePathForAgent(AGENT_ID), SESSION_KEY);
    expect(runtime?.sessionId).toBe(SOURCE_SESSION_ID);
    expect(runtime?.sessionFile).toBeUndefined();

    const record = getChat(SESSION_KEY);
    expect(record).toMatchObject({
      sessionId: SOURCE_SESSION_ID,
      agentId: AGENT_ID,
      projectId: DEFAULT_PROJECT_ID,
      title: "Briefing summary",
      isPinned: true,
      messageCount: 5,
    });
  });

  it("packs the transcript byte for byte, carries the upload, and strips machine and account identity", async () => {
    const record = await runExport(true);
    const { importId, staging } = await stageExport(record);
    await previewImport(importId);
    // The preview reads the parts in place; extract them to inspect the archive.
    await extractStagedArchive(importId, staging);
    const { bundle, dir } = bundleFrom(staging);

    expect(bundle.sessionKey).toBe(SESSION_KEY);
    expect(bundle.agentId).toBe(AGENT_ID);
    expect(bundle.projectId).toBe(DEFAULT_PROJECT_ID);
    expect(bundle.title).toBe("Briefing summary");
    expect(bundle.transcript.redacted).toBe(false);

    // Body below the header is unchanged.
    const packed = nodeFs.readFileSync(nodePath.join(dir, "transcript.jsonl"), "utf-8");
    const source = nodeFs.readFileSync(FIXTURE, "utf-8");
    expect(packed.split("\n").slice(1).join("\n").trim()).toBe(source.split("\n").slice(1).join("\n").trim());

    // The runtime fields that travel, and the ones that must not.
    expect(bundle.runtime).toMatchObject({
      model: "claude-fable-5-1",
      thinkingLevel: "high",
      origin: { label: "Web", provider: "web" },
    });
    const runtimeJson = JSON.stringify(bundle.runtime);
    for (const forbidden of [
      "execHost",
      "execNode",
      "authProfileOverride",
      "lastAccountId",
      "cliSessionIds",
      "acp",
      "accountId",
      "sessionFile",
    ]) {
      expect(runtimeJson, `runtime carries ${forbidden}`).not.toContain(forbidden);
    }

    // The upload travels with the conversation.
    expect(bundle.attachments).toHaveLength(1);
    expect(bundle.attachments?.[0]).toMatchObject({ workspaceId: "workspace-chat", path: "uploads/briefing.txt" });
    expect(nodeFs.readFileSync(nodePath.join(staging, bundle.attachments![0].archivePath!), "utf-8")).toBe(
      "the briefing bytes\n",
    );
  });

  it("sizes a chat for an estimate as the backup packs it: its uploads found the fast way, never below what is written", async () => {
    // A long transcript whose attachments line straddles the estimate scan's
    // 1 MiB read, and a CRLF line end, so the fast scan must join a line across
    // two reads to find the upload.
    const transcript = resolveSessionTranscriptPath(SOURCE_SESSION_ID, AGENT_ID);
    const [header, attachmentsLine, ...rest] = nodeFs.readFileSync(transcript, "utf-8").split("\n");
    expect(attachmentsLine).toContain("<chat-attachments>");
    const filler = JSON.stringify({ type: "message", id: "filler", message: { role: "assistant", content: "x".repeat(1024 * 1024 - header.length - 120) } });
    nodeFs.writeFileSync(transcript, [header, filler, `${attachmentsLine}\r`, ...rest].join("\n"));
    expect(Buffer.byteLength(`${header}\n${filler}\n`)).toBeLessThan(1024 * 1024);
    expect(Buffer.byteLength(`${header}\n${filler}\n${attachmentsLine}`)).toBeGreaterThan(1024 * 1024);

    const appended = (writer: ZipPartWriter, names: string[]) =>
      new Proxy(writer, {
        get(target, key, receiver) {
          if (key === "append" || key === "appendFile" || key === "measureFile" || key === "measureData") {
            return (...args: unknown[]) => {
              names.push(String(key === "appendFile" ? args[1] : args[0]));
              return (target as unknown as Record<string, (...a: unknown[]) => unknown>)[key as string](...args);
            };
          }
          const value = Reflect.get(target, key, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    const pack = async (writer: ZipPartWriter, includeSecrets: boolean) => {
      const names: string[] = [];
      const proxied = appended(writer, names);
      await chatPacker.pack(SESSION_KEY, {
        writer: proxied,
        includeWorkspaceFiles: false,
        includeSecrets,
        includeAgentSkills: false,
      });
      return names;
    };
    for (const includeSecrets of [false, true]) {
      const outDir = nodeFs.mkdtempSync(nodePath.join(directory, "parts-"));
      const real = new ZipPartWriter({ outDir, exportId: "chatsize" });
      const realNames = await pack(real, includeSecrets);
      await real.close();
      const sizing = new SizingPartWriter({ partBytesThreshold: 512 * 1024 * 1024 });
      const sizedNames = await pack(sizing, includeSecrets);
      // The same entries, the upload included, and never fewer bytes.
      expect(sizedNames).toEqual(realNames);
      expect(realNames.some((name) => name.endsWith("uploads/briefing.txt"))).toBe(true);
      expect(sizing.appendedBytes).toBeGreaterThanOrEqual(real.appendedBytes);
    }

    // The transcript grows: the next estimate reads only what was added, and finds the new upload there.
    nodeFs.writeFileSync(nodePath.join(workspaceRoot, "uploads", "second.txt"), "the second upload\n");
    nodeFs.appendFileSync(transcript, `\n${attachmentsLine.replaceAll("briefing.txt", "second.txt")}\n`);
    const grown = await pack(new SizingPartWriter({ partBytesThreshold: 512 * 1024 * 1024 }), false);
    expect(grown.filter((name) => name.endsWith("uploads/briefing.txt"))).toHaveLength(1);
    expect(grown.filter((name) => name.endsWith("uploads/second.txt"))).toHaveLength(1);
    // Rewritten shorter, it is read again from the start: the upload it no longer names is not counted.
    nodeFs.writeFileSync(transcript, [header, attachmentsLine.replaceAll("briefing.txt", "second.txt"), ...rest].join("\n"));
    const rewritten = await pack(new SizingPartWriter({ partBytesThreshold: 512 * 1024 * 1024 }), false);
    expect(rewritten.filter((name) => name.endsWith("uploads/briefing.txt"))).toHaveLength(0);
    expect(rewritten.filter((name) => name.endsWith("uploads/second.txt"))).toHaveLength(1);
  });

  it("leaves an upload named like a credential store out of a chat without secrets, and lists it as left out", async () => {
    const transcript = resolveSessionTranscriptPath(SOURCE_SESSION_ID, AGENT_ID);
    const attachmentsLine = nodeFs
      .readFileSync(transcript, "utf-8")
      .split("\n")
      .find((line) => line.includes("<chat-attachments>"))!;
    nodeFs.writeFileSync(nodePath.join(workspaceRoot, "uploads", ".env"), "OPENAI_API_KEY=not-a-real-key\n"); // secret-scan-ok: a fake key in a test upload
    nodeFs.appendFileSync(transcript, `\n${attachmentsLine.replaceAll("briefing.txt", ".env")}\n`);
    for (const includeSecrets of [false, true]) {
      const outDir = nodeFs.mkdtempSync(nodePath.join(directory, "parts-"));
      const writer = new ZipPartWriter({ outDir, exportId: "chatsecret" });
      const names: string[] = [];
      const appendFile = writer.appendFile.bind(writer);
      writer.appendFile = async (source, archivePath, ...rest) => {
        names.push(archivePath);
        return await appendFile(source, archivePath, ...rest);
      };
      await chatPacker.pack(SESSION_KEY, { writer, includeWorkspaceFiles: false, includeSecrets, includeAgentSkills: false });
      await writer.close();
      // The check sees the upload it carries...
      expect(names.some((name) => name.endsWith("uploads/briefing.txt"))).toBe(true);
      const carried = names.some((name) => name.endsWith("uploads/.env"));
      const listed = writer.leftOut.filter((file) => file.archivePath.endsWith("uploads/.env"));
      if (includeSecrets) {
        // ...a backup with secrets carries the credential store too...
        expect(carried).toBe(true);
        expect(listed).toEqual([]);
      } else {
        // ...and one without leaves it out and says so.
        expect(carried).toBe(false);
        expect(listed).toEqual([expect.objectContaining({ forName: true })]);
      }
    }
  });

  it("redacts token-shaped strings in the transcript when the export runs without secrets", async () => {
    const record = await runExport(false);
    const { importId, staging } = await stageExport(record);
    await previewImport(importId);
    // The preview reads the parts in place; extract them to inspect the archive.
    await extractStagedArchive(importId, staging);
    const { bundle, dir } = bundleFrom(staging);
    const packed = nodeFs.readFileSync(nodePath.join(dir, "transcript.jsonl"), "utf-8");

    expect(bundle.transcript.redacted).toBe(true);
    expect(packed).not.toContain(SECRET_TOKEN);
    expect(packed).toContain("sk-abc");
    // Everything else in the conversation survives.
    expect(packed).toContain("Thanks, that is what I needed.");
    expect(packed).toContain("<player-one-checkpoint>");
  });

  it("round-trips into a wiped instance: file, rows, project and upload all come back", async () => {
    const record = await runExport(true);
    const { importId } = await stageExport(record);

    wipeChat();
    nodeFs.rmSync(nodePath.join(workspaceRoot, "uploads", "briefing.txt"), { force: true });
    expect(getChat(SESSION_KEY)).toBeNull();

    const diff = await previewImport(importId);
    expect(diff.entities.map((entity) => entity.type)).toContain("chat");
    expect(diff.entities.find((entity) => entity.type === "chat")?.action).toBe("new");

    // The agent is not in this archive, so the operator maps it to the live
    // one. That is the ordinary cross-instance case, and the planner refuses
    // the import until the mapping is made.
    const result = await applyImport(importId, {
      perEntity: {},
      missingDeps: "abort",
      entityIdMap: { [`agent:${AGENT_ID}`]: AGENT_ID },
    });
    expect(result.applied).toBeGreaterThanOrEqual(1);

    const restored = getChat(SESSION_KEY);
    expect(restored).toMatchObject({
      agentId: AGENT_ID,
      projectId: DEFAULT_PROJECT_ID,
      title: "Briefing summary",
      isPinned: true,
      messageCount: 5,
    });

    const transcript = resolveSessionTranscriptPath(restored!.sessionId, AGENT_ID);
    expect(nodeFs.existsSync(transcript)).toBe(true);
    const lines = nodeFs.readFileSync(transcript, "utf-8").trim().split("\n");
    const header = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(header.id).toBe(restored!.sessionId);
    expect(lines.slice(1).join("\n")).toBe(
      nodeFs.readFileSync(FIXTURE, "utf-8").trim().split("\n").slice(1).join("\n"),
    );

    expect(SessionStore.get(sessionStorePathForAgent(AGENT_ID), SESSION_KEY)?.sessionId).toBe(restored!.sessionId);
    expect(nodeFs.readFileSync(nodePath.join(workspaceRoot, "uploads", "briefing.txt"), "utf-8")).toBe(
      "the briefing bytes\n",
    );
  });

  it("refuses to overwrite a chat that is live here, and keeps it untouched", async () => {
    const record = await runExport(true);
    const { importId } = await stageExport(record);
    const before = getChat(SESSION_KEY);

    const diff = await previewImport(importId);
    expect(diff.entities.find((entity) => entity.type === "chat")?.action).toBe("collision");

    await expect(
      applyImport(importId, {
        perEntity: { [`chat:${SESSION_KEY}`]: "overwrite" },
        missingDeps: "abort",
        entityIdMap: { [`agent:${AGENT_ID}`]: AGENT_ID },
      }),
    ).rejects.toThrow("cannot be overwritten by an import");

    // The live chat is exactly as it was, and its transcript is still there.
    expect(getChat(SESSION_KEY)).toMatchObject({
      sessionId: before!.sessionId,
      title: before!.title,
      messageCount: before!.messageCount,
    });
    expect(nodeFs.existsSync(resolveSessionTranscriptPath(SOURCE_SESSION_ID, AGENT_ID))).toBe(true);
  });

  it("skips a colliding chat by default, writing nothing", async () => {
    const record = await runExport(true);
    const { importId } = await stageExport(record);

    await previewImport(importId);
    const result = await applyImport(importId, {
      perEntity: {},
      missingDeps: "abort",
      entityIdMap: { [`agent:${AGENT_ID}`]: AGENT_ID },
    });
    expect(result.applied).toBe(0);
    expect(getChat(SESSION_KEY)?.sessionId).toBe(SOURCE_SESSION_ID);
  });

  it("lets an import restore a chat the operator has moved to Trash", async () => {
    const record = await runExport(true);
    const { importId } = await stageExport(record);

    // The documented way to replace a chat: clear it out through Trash first.
    // A chat in Trash is not live, so the import must no longer see a collision.
    const live = getChat(SESSION_KEY)!;
    trashChatMoveTree(
      SESSION_KEY,
      [{ key: SESSION_KEY, parentKey: null, parentRelation: null, sessionId: live.sessionId, agentId: AGENT_ID, title: live.title }],
      () => ({
        activeKey: SESSION_KEY,
        members: [{ key: SESSION_KEY, sessionId: live.sessionId, agentId: AGENT_ID, childKeys: [] }],
      }),
    );

    const diff = await previewImport(importId);
    expect(diff.entities.find((entity) => entity.type === "chat")?.action).toBe("new");

    const result = await applyImport(importId, {
      perEntity: {},
      missingDeps: "abort",
      entityIdMap: { [`agent:${AGENT_ID}`]: AGENT_ID },
    });
    expect(result.applied).toBe(1);
    expect(getChat(SESSION_KEY)?.title).toBe("Briefing summary");
  });

  it("round-trips with secrets off, the default: usage counters survive and previews are masked", async () => {
    const record = await runExport(false);
    const { importId } = await stageExport(record);
    await previewImport(importId);
    const { bundle } = bundleFrom(importExtractDir(importId));

    // Token COUNTS are usage metrics, not secrets. A blanket secret-name sweep
    // reads "inputTokens" as token-bearing and replaces the number with a
    // sentinel, which the catalogue then refuses on import.
    expect(bundle.catalogue?.inputTokens).toBe(0);
    expect(bundle.catalogue?.messageCount).toBe(5);
    expect(typeof bundle.catalogue?.totalTokens).toBe("number");

    wipeChat();
    const result = await applyImport(importId, {
      perEntity: {},
      missingDeps: "abort",
      entityIdMap: { [`agent:${AGENT_ID}`]: AGENT_ID },
    });
    expect(result.applied).toBe(1);
    expect(getChat(SESSION_KEY)?.messageCount).toBe(5);
  });

  it("masks a token-shaped string in a stored preview, not just in the transcript", async () => {
    await SessionStore.update(sessionStorePathForAgent(AGENT_ID), SESSION_KEY, async () => ({}));
    const { updateChat } = await import("../../runtime/src/chat-catalog/store.js");
    updateChat(SESSION_KEY, { lastText: `deploy --api-key ${SECRET_TOKEN}` });

    const record = await runExport(false);
    const { importId } = await stageExport(record);
    await previewImport(importId);
    const { bundle } = bundleFrom(importExtractDir(importId));

    // The transcript redaction would be pointless if the same string travelled
    // in clear in the row beside it.
    expect(JSON.stringify(bundle.catalogue)).not.toContain(SECRET_TOKEN);
  });

  it("rewrites the attachment manifest inside the transcript when the workspace is remapped", async () => {
    const secondRoot = nodePath.join(directory, "workspace-two");
    nodeFs.mkdirSync(secondRoot, { recursive: true });
    const now = new Date().toISOString();
    getDb()
      .prepare(
        `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(...sqlParams("workspace-two", "two", "Second workspace", null, secondRoot, now, now));

    const record = await runExport(true);
    const { importId } = await stageExport(record);
    wipeChat();

    await previewImport(importId);
    const result = await applyImport(importId, {
      perEntity: {},
      missingDeps: "abort",
      entityIdMap: {
        [`agent:${AGENT_ID}`]: AGENT_ID,
        "workspace:workspace-chat": "workspace-two",
      },
    });
    expect(result.applied).toBe(1);

    // The upload lands in the mapped workspace...
    expect(nodeFs.readFileSync(nodePath.join(secondRoot, "uploads", "briefing.txt"), "utf-8")).toBe(
      "the briefing bytes\n",
    );
    // ...and the transcript now points at it, or the restored chat would show
    // an attachment the agent cannot open.
    const restored = getChat(SESSION_KEY)!;
    const transcript = nodeFs.readFileSync(resolveSessionTranscriptPath(restored.sessionId, AGENT_ID), "utf-8");
    expect(transcript).toContain('workspace-two');
    expect(transcript).not.toContain('workspace-chat');
    // Only the manifest changed: the words around it are untouched.
    expect(transcript).toContain("Here is the recording, please summarise it.");
  });

  it("skips a chat whose transcript is gone instead of failing the whole export", async () => {
    nodeFs.rmSync(resolveSessionTranscriptPath(SOURCE_SESSION_ID, AGENT_ID), { force: true });

    const record = await runExport(true);
    // The export's own sidecar manifest, not the staged copy: an archive with
    // no entities has nothing for a preview to extract.
    const exportDir = nodePath.join(dataDir(), "backups", "exports", record.id);
    const sidecar = nodeFs.readdirSync(exportDir).find((name) => name.endsWith(".master-manifest.json"))!;
    const manifest = JSON.parse(nodeFs.readFileSync(nodePath.join(exportDir, sidecar), "utf-8")) as {
      entities: Array<{ type: string }>;
      skipped?: Array<{ type: string; id: string; reason: string }>;
    };

    expect(record.status).toBe("ready");
    expect(manifest.entities.some((entity) => entity.type === "chat")).toBe(false);
    expect(manifest.skipped).toEqual([
      expect.objectContaining({ type: "chat", id: SESSION_KEY, reason: expect.stringContaining("absent") }),
    ]);
  });

  it("records an upload whose file has gone and still packs the conversation", async () => {
    nodeFs.rmSync(nodePath.join(workspaceRoot, "uploads", "briefing.txt"), { force: true });

    const record = await runExport(true);
    const { importId } = await stageExport(record);
    await previewImport(importId);
    const { bundle } = bundleFrom(importExtractDir(importId));

    expect(bundle.attachments).toEqual([
      expect.objectContaining({ path: "uploads/briefing.txt", missing: true }),
    ]);
    expect(bundle.attachments?.[0]?.archivePath).toBeUndefined();

    // The conversation still restores; only the file is unavailable.
    wipeChat();
    const result = await applyImport(importId, {
      perEntity: {},
      missingDeps: "abort",
      entityIdMap: { [`agent:${AGENT_ID}`]: AGENT_ID },
    });
    expect(result.applied).toBe(1);
    expect(getChat(SESSION_KEY)?.title).toBe("Briefing summary");
  });

  it("refuses a re-trash whose Trash record names a different generation", async () => {
    // The sequence a chat import creates: Trash a chat, bring it back from an
    // archive (a fresh generation, because the old transcript is still on
    // disk), then Trash it again. The stored record still describes the old
    // generation, and the active catalogue hides a chat only while the two
    // match -- so reusing that record used to answer "moved" while hiding
    // nothing, leaving a chat nobody could trash.
    const live = getChat(SESSION_KEY)!;
    const trash = (sessionId: string) =>
      trashChatMoveTree(
        SESSION_KEY,
        [{ key: SESSION_KEY, parentKey: null, parentRelation: null, sessionId, agentId: AGENT_ID, title: null }],
        () => ({
          activeKey: SESSION_KEY,
          members: [{ key: SESSION_KEY, sessionId, agentId: AGENT_ID, childKeys: [] }],
        }),
      );
    trash(live.sessionId);

    const record = await runExport(true);
    const { importId } = await stageExport(record);
    await previewImport(importId);
    await applyImport(importId, {
      perEntity: {},
      missingDeps: "abort",
      entityIdMap: { [`agent:${AGENT_ID}`]: AGENT_ID },
    });
    const restored = getChat(SESSION_KEY)!;
    expect(restored.sessionId).not.toBe(live.sessionId);

    // Trashing again must refuse rather than reuse the stale record. An
    // unsupplied generation is the case that used to slip through, because
    // `trash.move` sends none of its own.
    expect(() =>
      trashChatMoveTree(SESSION_KEY, [], () => ({
        activeKey: SESSION_KEY,
        members: [{ key: SESSION_KEY, sessionId: restored.sessionId, agentId: AGENT_ID, childKeys: [] }],
      })),
    ).toThrow(/trash_generation_conflict/);

    // And the chat is still there to be dealt with, not silently half-hidden.
    expect(getChat(SESSION_KEY)?.sessionId).toBe(restored.sessionId);
  });

  it("leaves the Trash marker in place after a permanent transcript delete, by design", async () => {
    // Permanent deletion is two phases and this is the first. `sessions.delete`
    // with purgeTranscript removes the transcripts, deepest-first across a
    // tree; the markers are what the SECOND phase consumes, and the tree purge
    // removes them atomically once it has verified the whole tree. A marker
    // surviving this call is therefore correct, not a leak -- removing it here
    // would leave the tree purge with `trash_chat_snapshot_missing` and a
    // half-purged tree with no proof left to finish from.
    //
    // Written down because it reads exactly like a leak from one key's point of
    // view, and acting on that reading breaks the protocol. The live symptom
    // that led here was different: a marker that legitimately survived phase
    // one, on a key that had since adopted a NEW generation, which is the
    // conflict `trash_generation_conflict` now reports.
    const live = getChat(SESSION_KEY)!;
    trashChatMoveTree(
      SESSION_KEY,
      [
        {
          key: SESSION_KEY,
          parentKey: null,
          parentRelation: null,
          sessionId: live.sessionId,
          agentId: AGENT_ID,
          title: null,
        },
      ],
      () => ({
        activeKey: SESSION_KEY,
        members: [{ key: SESSION_KEY, sessionId: live.sessionId, agentId: AGENT_ID, childKeys: [] }],
      }),
    );
    nodeFs.rmSync(resolveSessionTranscriptPath(live.sessionId, AGENT_ID), { force: true });

    expect(getTrashItem("chat", SESSION_KEY)).not.toBeNull();
  });

  // A title with no recorded source is protected from machine writes. Import
  // saved it as `system`, which the auto-titler replaces once a chat passes a
  // hundred words, so an exported and imported chat lost the title the
  // operator had kept (#825).
  it("keeps a title the archive recorded no source for protected from the auto-titler (#825)", async () => {
    const storePath = sessionStorePathForAgent(AGENT_ID);
    const key = "agent:main:web:chat-export-no-source";
    await restoreChatSession({
      agentId: AGENT_ID,
      sessionKey: key,
      sessionId: "77777777-6666-4555-8444-333333333333",
      sourceTranscriptPath: FIXTURE,
      projectId: DEFAULT_PROJECT_ID,
      title: "Budget",
    });
    expect(SessionStore.get(storePath, key)).toMatchObject({ title: "Budget", titleSource: null });

    const auto = await SessionStore.setTitle(storePath, key, "A generated summary", "auto");

    expect(auto.state).toBe("unchanged");
    expect(SessionStore.get(storePath, key)).toMatchObject({ title: "Budget", titleSource: null });
    expect(getChat(key)?.title).toBe("Budget");
  });

  it("keeps an archived machine source replaceable, as it was where it came from", async () => {
    const storePath = sessionStorePathForAgent(AGENT_ID);
    const key = "agent:main:web:chat-export-derived";
    await restoreChatSession({
      agentId: AGENT_ID,
      sessionKey: key,
      sessionId: "77777777-6666-4555-8444-222222222222",
      sourceTranscriptPath: FIXTURE,
      projectId: DEFAULT_PROJECT_ID,
      title: "first message words",
      titleSource: "derived",
    });

    const auto = await SessionStore.setTitle(storePath, key, "A generated summary", "auto");

    expect(auto.state).toBe("changed");
    expect(SessionStore.get(storePath, key)).toMatchObject({ title: "A generated summary", titleSource: "auto" });
  });

  it("undo removes the transcript, the runtime row and the catalogue row", async () => {
    const secondKey = "agent:main:web:chat-export-undo";
    const restored = await restoreChatSession({
      agentId: AGENT_ID,
      sessionKey: secondKey,
      sessionId: "99999999-8888-7777-6666-555555555555",
      sourceTranscriptPath: FIXTURE,
      projectId: DEFAULT_PROJECT_ID,
      title: "Undo me",
    });
    expect(getChat(secondKey)).not.toBeNull();

    await restored.undo();

    expect(getChat(secondKey)).toBeNull();
    expect(SessionStore.get(sessionStorePathForAgent(AGENT_ID), secondKey)).toBeUndefined();
    expect(nodeFs.existsSync(restored.transcriptPath)).toBe(false);
  });

  /** Seed a helper chat under a lead, through the seam, the way a spawn would leave it. */
  async function seedHelper(key: string, sessionId: string, lead: string, children: string[] = []) {
    return await restoreChatSession({
      agentId: AGENT_ID,
      sessionKey: key,
      sessionId,
      sourceTranscriptPath: FIXTURE,
      projectId: DEFAULT_PROJECT_ID,
      title: `Helper ${key}`,
      runtime: { subagentRole: "orchestrator" },
      lineage: { spawnedBy: lead, childSessionKeys: children },
    });
  }

  function catalogueLineage(key: string) {
    return getChatCatalogDb()
      .prepare(`SELECT leadKey, rootKey, depth, chatKind FROM session_index WHERE sessionKey = ?`)
      .get(key) as { leadKey: string | null; rootKey: string; depth: number; chatKind: string } | undefined;
  }

  function transcriptHeader(key: string): Record<string, unknown> {
    const chat = getChat(key)!;
    const path = resolveSessionTranscriptPath(chat.sessionId, AGENT_ID);
    return JSON.parse(nodeFs.readFileSync(path, "utf-8").split("\n")[0]) as Record<string, unknown>;
  }

  it("the seam writes a helper's lineage and projects it: lead, root, depth, kind", async () => {
    const helperKey = "agent:main:subagent:seam-helper";
    await seedHelper(helperKey, "77777777-6666-5555-4444-111111111111", SESSION_KEY);

    expect(SessionStore.get(sessionStorePathForAgent(AGENT_ID), helperKey)).toMatchObject({
      spawnedBy: SESSION_KEY,
      rootSessionKey: SESSION_KEY,
      spawnDepth: 1,
    });
    expect(catalogueLineage(helperKey)).toMatchObject({ leadKey: SESSION_KEY, rootKey: SESSION_KEY, depth: 1 });
    expect(transcriptHeader(helperKey).parentSession).toBe(SESSION_KEY);
  });

  it("brings a chat tree back connected: lead, root, depth, children and the catalogue projection", async () => {
    const helperKey = "agent:main:subagent:tree-helper";
    const deeperKey = "agent:main:subagent:tree-helper-child";
    const strayKey = "agent:main:subagent:never-existed";
    const store = sessionStorePathForAgent(AGENT_ID);
    await seedHelper(helperKey, "77777777-6666-5555-4444-222222222222", SESSION_KEY, [deeperKey]);
    await seedHelper(deeperKey, "77777777-6666-5555-4444-333333333333", helperKey);
    // The lead names its helper and a child that is not a chat anywhere.
    await SessionStore.update(store, SESSION_KEY, async () => ({ childSessionKeys: [helperKey, strayKey] }));
    expect(SessionStore.get(store, deeperKey)).toMatchObject({ rootSessionKey: SESSION_KEY, spawnDepth: 2 });

    // The lead alone is chosen; its helpers come as dependencies, so the
    // children are applied before the parent that names them.
    const record = await runExport(true, { includeDependencies: true });
    const { importId } = await stageExport(record);
    for (const key of [SESSION_KEY, helperKey, deeperKey]) {
      const chat = getChat(key)!;
      nodeFs.rmSync(resolveSessionTranscriptPath(chat.sessionId, AGENT_ID), { force: true });
      await SessionStore.deleteIfSessionId(store, key, chat.sessionId);
      deleteChats([key]);
    }
    expect(getChat(helperKey)).toBeNull();

    await previewImport(importId);
    const result = await applyImport(importId, { perEntity: {}, missingDeps: "abort" });
    expect(result.applied).toBe(3);

    expect(SessionStore.get(store, helperKey)).toMatchObject({
      spawnedBy: SESSION_KEY,
      rootSessionKey: SESSION_KEY,
      spawnDepth: 1,
      childSessionKeys: [deeperKey],
    });
    expect(SessionStore.get(store, deeperKey)).toMatchObject({
      spawnedBy: helperKey,
      rootSessionKey: SESSION_KEY,
      spawnDepth: 2,
    });
    // The lead keeps the child that came back and loses the one that was nowhere.
    expect(SessionStore.get(store, SESSION_KEY)?.childSessionKeys).toEqual([helperKey]);
    expect(SessionStore.get(store, SESSION_KEY)?.spawnedBy).toBeUndefined();

    expect(catalogueLineage(helperKey)).toMatchObject({ leadKey: SESSION_KEY, rootKey: SESSION_KEY, depth: 1 });
    expect(catalogueLineage(deeperKey)).toMatchObject({ leadKey: helperKey, rootKey: SESSION_KEY, depth: 2 });
    expect(transcriptHeader(deeperKey).parentSession).toBe(helperKey);
  });

  // A move rewrites who a chat reports to and keeps who started it; a backup
  // carries both, so the chat comes back in the place the move gave it.
  it("brings a moved helper back under the manager it reports to, with who started it kept", async () => {
    const managerKey = "agent:main:subagent:move-manager";
    const movedKey = "agent:main:subagent:move-worker";
    const store = sessionStorePathForAgent(AGENT_ID);
    await seedHelper(managerKey, "77777777-6666-5555-4444-555555555555", SESSION_KEY, [movedKey]);
    await restoreChatSession({
      agentId: AGENT_ID,
      sessionKey: movedKey,
      sessionId: "77777777-6666-5555-4444-666666666666",
      sourceTranscriptPath: FIXTURE,
      projectId: DEFAULT_PROJECT_ID,
      title: `Helper ${movedKey}`,
      runtime: {},
      lineage: { spawnedBy: SESSION_KEY, reportsTo: managerKey },
    });
    const place = { spawnedBy: SESSION_KEY, reportsTo: managerKey, rootSessionKey: SESSION_KEY, spawnDepth: 2 };
    expect(SessionStore.get(store, movedKey)).toMatchObject(place);
    expect(catalogueLineage(movedKey)).toMatchObject({ leadKey: managerKey, rootKey: SESSION_KEY, depth: 2 });

    const chats = [SESSION_KEY, managerKey, movedKey];
    const { importId } = await stageExport(await runExport(true, { chats, includeDependencies: true }));
    for (const key of [SESSION_KEY, managerKey, movedKey]) {
      const chat = getChat(key)!;
      nodeFs.rmSync(resolveSessionTranscriptPath(chat.sessionId, AGENT_ID), { force: true });
      await SessionStore.deleteIfSessionId(store, key, chat.sessionId);
      deleteChats([key]);
    }
    await previewImport(importId);
    const result = await applyImport(importId, { perEntity: {}, missingDeps: "abort" });
    expect(result.applied).toBe(3);

    expect(SessionStore.get(store, movedKey)).toMatchObject(place);
    expect(catalogueLineage(movedKey)).toMatchObject({ leadKey: managerKey, rootKey: SESSION_KEY, depth: 2 });
    expect(transcriptHeader(movedKey).parentSession).toBe(managerKey);
  });

  it("a helper whose lead is live here is linked to it; one whose lead is nowhere becomes a root of its own", async () => {
    const helperKey = "agent:main:subagent:orphan-helper";
    const store = sessionStorePathForAgent(AGENT_ID);
    const seeded = await seedHelper(helperKey, "77777777-6666-5555-4444-444444444444", SESSION_KEY);

    const linked = await stageExport(await runExport(true, { chats: [helperKey] }));
    const alone = await stageExport(await runExport(true, { chats: [helperKey] }));
    await seeded.undo();

    // First: the lead is still live here, so the helper hangs under it again.
    await previewImport(linked.importId);
    await applyImport(linked.importId, {
      perEntity: {},
      missingDeps: "abort",
      entityIdMap: { [`agent:${AGENT_ID}`]: AGENT_ID },
    });
    expect(SessionStore.get(store, helperKey)).toMatchObject({ spawnedBy: SESSION_KEY, spawnDepth: 1 });
    expect(catalogueLineage(helperKey)?.leadKey).toBe(SESSION_KEY);

    // Then: neither the helper nor its lead is here, and the archive does not
    // hold the lead either, so the link is dropped rather than left dangling.
    await (await seedHelper(helperKey, "77777777-6666-5555-4444-444444444444", SESSION_KEY)).undo();
    wipeChat();
    await previewImport(alone.importId);
    await applyImport(alone.importId, {
      perEntity: {},
      missingDeps: "abort",
      entityIdMap: { [`agent:${AGENT_ID}`]: AGENT_ID },
    });
    const row = SessionStore.get(store, helperKey);
    expect(row?.spawnedBy).toBeUndefined();
    expect(row?.rootSessionKey).toBeUndefined();
    expect(row?.spawnDepth).toBeUndefined();
    expect(transcriptHeader(helperKey).parentSession).toBeUndefined();
    expect(catalogueLineage(helperKey)?.leadKey ?? null).toBeNull();
  });

  it("a version 1 bundle's lead, recorded under parentSessionKey, is written back as spawnedBy", async () => {
    const helperKey = "agent:main:subagent:v1-helper";
    const segment = flowArchiveSegment(helperKey);
    const staging = nodePath.join(directory, "v1-staging");
    nodeFs.mkdirSync(nodePath.join(staging, "chats", segment), { recursive: true });
    nodeFs.copyFileSync(FIXTURE, nodePath.join(staging, "chats", segment, "transcript.jsonl"));
    // Typed as the applier reads a bundle, not as the packer writes one today:
    // a version 1 bundle has no spawnedBy or rootSessionKey.
    const bundle: AppliedChatBundle = {
      bundleVersion: 1,
      sessionKey: helperKey,
      sessionId: "77777777-6666-5555-4444-555555555555",
      agentId: AGENT_ID,
      projectId: DEFAULT_PROJECT_ID,
      title: "From an older backup",
      titleSource: "user",
      header: {},
      catalogue: { messageCount: 5 },
      runtime: { spawnDepth: 1 },
      links: { parentSessionKey: SESSION_KEY, childSessionKeys: [], handoffFromSessionKey: null },
      attachments: [],
      transcript: { path: `chats/${segment}/transcript.jsonl`, entryLines: 5, bytes: 1, redacted: false },
    };
    nodeFs.writeFileSync(nodePath.join(staging, "chats", segment, "chat.json"), JSON.stringify(bundle));

    const wrote = await chatApplier.apply(
      { type: "chat", id: helperKey, name: "x", path: `chats/${segment}/chat.json`, sha256: "", bytes: 0, deps: [], partNumber: 1 },
      { stagingDir: staging, resolution: "skip", includeSecrets: true },
    );
    expect(wrote).toBe(true);
    expect(SessionStore.get(sessionStorePathForAgent(AGENT_ID), helperKey)).toMatchObject({
      spawnedBy: SESSION_KEY,
      rootSessionKey: SESSION_KEY,
      spawnDepth: 1,
    });
    expect(catalogueLineage(helperKey)).toMatchObject({ leadKey: SESSION_KEY, depth: 1 });
  });

  it("an import writes only the runtime fields an export writes: no stored last turn, no helper workspace, no path", async () => {
    const helperKey = "agent:main:subagent:hand-edited";
    const segment = flowArchiveSegment(helperKey);
    const staging = nodePath.join(directory, "hand-edited-staging");
    nodeFs.mkdirSync(nodePath.join(staging, "chats", segment), { recursive: true });
    nodeFs.copyFileSync(FIXTURE, nodePath.join(staging, "chats", segment, "transcript.jsonl"));
    const sessionId = "77777777-6666-5555-4444-666666666666";
    // An archive whose runtime was edited by hand after the export.
    const bundle: AppliedChatBundle = {
      bundleVersion: 2,
      sessionKey: helperKey,
      sessionId,
      agentId: AGENT_ID,
      projectId: DEFAULT_PROJECT_ID,
      title: "Edited after export",
      titleSource: "user",
      header: {},
      catalogue: { messageCount: 5 },
      runtime: {
        model: "claude-opus-5",
        spawnDepth: 1,
        spawnedWorkspaceDir: "/somewhere/else",
        sessionFile: "/somewhere/else/transcript.jsonl",
        execHost: "gateway",
        lastTurn: {
          sessionId,
          turn: { sessionId, sessionFile: "/somewhere/else/a.jsonl", workspaceDir: "/somewhere/else", agentDir: "/x" },
          request: { startedAt: 1, provider: "anthropic", model: "claude-opus-5", promptTokens: 10 },
        },
        origin: { label: "a chat", provider: "webchat", accountId: "someone" },
      },
      links: { spawnedBy: SESSION_KEY, childSessionKeys: [], handoffFromSessionKey: null },
      attachments: [],
      transcript: { path: `chats/${segment}/transcript.jsonl`, entryLines: 5, bytes: 1, redacted: false },
    };
    nodeFs.writeFileSync(nodePath.join(staging, "chats", segment, "chat.json"), JSON.stringify(bundle));

    const wrote = await chatApplier.apply(
      { type: "chat", id: helperKey, name: "x", path: `chats/${segment}/chat.json`, sha256: "", bytes: 0, deps: [], partNumber: 1 },
      { stagingDir: staging, resolution: "skip", includeSecrets: true },
    );

    expect(wrote).toBe(true);
    const row = SessionStore.get(sessionStorePathForAgent(AGENT_ID), helperKey);
    expect(row).toMatchObject({ model: "claude-opus-5", spawnDepth: 1, origin: { label: "a chat", provider: "webchat" } });
    expect(row).not.toHaveProperty("lastTurn");
    expect(row).not.toHaveProperty("spawnedWorkspaceDir");
    expect(row).not.toHaveProperty("sessionFile");
    expect(row).not.toHaveProperty("execHost");
    expect(row?.origin).not.toHaveProperty("accountId");
  });

  it("one rule names a chat on the target: the plan's own mapping, else the key under its mapped agent", () => {
    const agentMap = { entityIdMap: { "agent:main": "research" } };
    expect(targetChatKey(agentMap, "agent:main:web:abc")).toBe("agent:research:web:abc");
    // The plan naming the same key is the default and does not stop the rewrite.
    expect(targetChatKey({ entityIdMap: { ...agentMap.entityIdMap, "chat:agent:main:web:abc": "agent:main:web:abc" } }, "agent:main:web:abc")).toBe(
      "agent:research:web:abc",
    );
    // A chat the operator mapped to a live one keeps that one's name.
    expect(targetChatKey({ entityIdMap: { "chat:agent:main:web:abc": "agent:main:web:live" } }, "agent:main:web:abc")).toBe(
      "agent:main:web:live",
    );
    expect(targetChatKey(agentMap, "subagent:xyz")).toBe("subagent:xyz");
  });

  it("names the agent and the linked child chats as dependencies", async () => {
    const childKey = "agent:main:web:chat-export-child";
    await restoreChatSession({
      agentId: AGENT_ID,
      sessionKey: childKey,
      sessionId: "77777777-6666-5555-4444-333333333333",
      sourceTranscriptPath: FIXTURE,
      projectId: DEFAULT_PROJECT_ID,
      title: "Subagent run",
    });
    await SessionStore.update(sessionStorePathForAgent(AGENT_ID), SESSION_KEY, async () => ({
      childSessionKeys: [childKey],
    }));

    const deps = await chatPacker.deps(SESSION_KEY);
    expect(deps).toContain(`agent:${AGENT_ID}`);
    expect(deps).toContain(`chat:${childKey}`);
  });

  it("refuses a chat outside the selected project scope", async () => {
    await expect(
      Promise.resolve().then(() => chatPacker.list([SESSION_KEY], { projectIds: ["some-other-project"] })),
    ).rejects.toThrow("outside the selected project scope");
  });

  it("rewrites the agent segment of a session key and leaves other keys alone", () => {
    expect(rewriteSessionKeyAgent("agent:main:web:abc", "research")).toBe("agent:research:web:abc");
    expect(rewriteSessionKeyAgent("subagent:xyz", "research")).toBe("subagent:xyz");
  });

  it("keeps no runtime field that was not allow-listed", () => {
    const portable = portableChatRuntime({
      sessionId: "s",
      updatedAt: 1,
      model: "claude-opus-5",
      execHost: "mai",
      loadedTools: ["one"],
      skillsSnapshot: { anything: true },
    } as never);
    expect(portable).toEqual({ model: "claude-opus-5" });
  });
});
