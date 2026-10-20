import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadA2aInstanceIdentity } from "../../a2a/identity.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../../agents/policy/local-resource-principal.js";
import {
  CHAT_UPLOAD_MAX_FILES,
  DEFAULT_CHAT_UPLOAD_QUOTA_MB,
  resolveChatUploadLimits,
} from "../../agents/sandbox/chat-upload-quota.js";
import { chatUploadFolderName } from "../../agents/sandbox/chat-uploads.js";
import { sessionIndexSetProjectIds } from "../../chat-catalog/session-index.js";
import {
  closeChatCatalogDbForTests,
  getChatCatalogDb,
  setChatCatalogDbPathForTests,
} from "../../chat-catalog/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { setGlobalPluginLogger } from "../../logging/tagged-log.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { createProject, setProjectDefaultWorkspace, setProjectLink } from "../../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { resolveGeneratedMediaDir } from "../../sessions/generated-media-destination.js";
import type { MsgContext, TemplateContext } from "../templating.js";
import { importInboundMedia } from "./inbound-media-attachments.js";
import { stageSandboxMedia } from "./stage-sandbox-media.js";

// How eviction reads the chat index: counted, and stamped with how much other
// work had run by then, so a case can say whether and how it was read.
const indexReads = vi.hoisted(() => ({
  list: 0,
  pages: [] as number[],
  turns: 0,
  /** What happens in the chat index while a page is read: a message arriving, say. */
  onPage: undefined as ((page: number) => void) | undefined,
}));
vi.mock("../../chat-catalog/session-index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../chat-catalog/session-index.js")>();
  return {
    ...actual,
    sessionIndexList: (...args: Parameters<typeof actual.sessionIndexList>) => {
      indexReads.list += 1;
      return actual.sessionIndexList(...args);
    },
    sessionIndexActivityPage: (...args: Parameters<typeof actual.sessionIndexActivityPage>) => {
      indexReads.pages.push(indexReads.turns);
      const page = actual.sessionIndexActivityPage(...args);
      indexReads.onPage?.(indexReads.pages.length);
      return page;
    },
  };
});

/**
 * A jailed agent's chat: never the project workspace, and never past the
 * agent's upload quota (audit item A4).
 *
 * Real stores and the real jail status: the chat is filed in a project with a
 * default workspace in the session index, the workspaces are registered rows,
 * and the agent is jailed by its registration on disk. The two steps that copy
 * a received file are the real ones: the workspace import that gives the
 * message its manifest, and the sandbox staging that gives the run its path.
 *
 * Without the fix: the import writes the stranger's file into the project's
 * workspace on the host, and every file is copied however full the agent is.
 */

const JAILED = "visitors";
const OPEN = "helper";
const chatOf = (agentId: string, peer: string) => `agent:${agentId}:telegram:direct:${peer}`;
const KB = 1024;

let root: string;
let stateDir: string;
let projectWorkspace: string;
let caseNumber = 0;

const agentWorkspace = (agentId: string) => path.join(root, "workspaces", agentId);

function config(uploadQuotaMb?: number): PlayerOneConfig {
  return {
    agents: {
      list: [
        {
          id: JAILED,
          workspace: agentWorkspace(JAILED),
          sandbox: {
            mode: "all",
            scope: "agent",
            workspaceAccess: "rw",
            ...(uploadQuotaMb === undefined ? {} : { uploadQuotaMb }),
          },
        },
        { id: OPEN, workspace: agentWorkspace(OPEN) },
      ],
    },
  } as PlayerOneConfig;
}

function registerAgents(cfg: PlayerOneConfig): void {
  fs.writeFileSync(path.join(stateDir, "1p.json"), JSON.stringify(cfg));
  invalidateAgentLocalResourcePrincipalCache();
}

function insertWorkspace(id: string, localPath: string): void {
  fs.mkdirSync(localPath, { recursive: true });
  getOrchestrationDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt)
       VALUES (?, ?, ?, NULL, ?, 0, ?, ?)`,
    )
    .run(id, id, id, localPath, "2026-10-20T00:00:00.000Z", "2026-10-20T00:00:00.000Z");
}

/** A chat of `agentId` with a peer, filed in a project whose default workspace is the operator's. */
function chatInProject(agentId: string, peer: string, projectId: string): string {
  const sessionKey = chatOf(agentId, peer);
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, projectId, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, '2026-10-20T00:00:00.000Z', '2026-10-20T00:00:00.000Z')`,
    )
    .run(sessionKey, `sid-${sessionKey}`, agentId, DEFAULT_PROJECT_ID);
  sessionIndexSetProjectIds([sessionKey], projectId);
  return sessionKey;
}

beforeEach(() => {
  caseNumber += 1;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "inbound-jailed-")));
  stateDir = path.join(root, "state");
  fs.mkdirSync(path.join(stateDir, "media", "inbound"), { recursive: true });
  vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", path.join(stateDir, "1p.json"));
  setChatCatalogDbPathForTests(path.join(root, "1p.db"));
  setOrchestrationDbPathForTests(path.join(root, "orchestration.db"));
  registerAgents(config());
  // The instance identity a running gateway has from its first boot: the key
  // chat folders are named under.
  expect(loadA2aInstanceIdentity().ok).toBe(true);
  insertWorkspace(`ws-${JAILED}`, agentWorkspace(JAILED));
  insertWorkspace(`ws-${OPEN}`, agentWorkspace(OPEN));
  projectWorkspace = path.join(root, "workspaces", "project");
  insertWorkspace("ws-project", projectWorkspace);
});

afterEach(() => {
  closeChatCatalogDbForTests();
  closeOrchestrationDb();
  setChatCatalogDbPathForTests(null);
  setOrchestrationDbPathForTests(null);
  vi.unstubAllEnvs();
  invalidateAgentLocalResourcePrincipalCache();
  fs.rmSync(root, { recursive: true, force: true });
});

function project(): string {
  const created = createProject({ name: `Shop ${caseNumber}` });
  setProjectLink({ projectId: created.id, entityType: "workspace", entityId: "ws-project", access: "manage" });
  setProjectDefaultWorkspace(created.id, "ws-project");
  return created.id;
}

/** A file a channel saved into the media store. */
function received(name: string, bytes: number | string): string {
  const file = path.join(stateDir, "media", "inbound", name);
  fs.writeFileSync(file, typeof bytes === "string" ? bytes : Buffer.alloc(bytes, 7));
  return file;
}

/** One message through both copy steps, in the order `getReply` runs them. */
async function deliver(params: { agentId: string; sessionKey: string; mediaPath: string; cfg?: PlayerOneConfig }) {
  const cfg = params.cfg ?? config();
  const ctx: MsgContext = { Body: "", Provider: "telegram", MediaPath: params.mediaPath, MediaType: "image/jpeg" };
  const imported = await importInboundMedia({
    ctx,
    cfg,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    workspaceDir: agentWorkspace(params.agentId),
  });
  const sessionCtx: TemplateContext = { ...ctx };
  await stageSandboxMedia({
    ctx,
    sessionCtx,
    cfg,
    sessionKey: params.sessionKey,
    workspaceDir: agentWorkspace(params.agentId),
  });
  return { refs: imported.files.map((file) => file.ref), stagedPath: ctx.MediaPath };
}

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
}

describe("a jailed agent's chat filed in a project", () => {
  it("never stages a visitor's upload into the project's workspace", async () => {
    const sessionKey = chatInProject(JAILED, "111", project());

    const { refs, stagedPath } = await deliver({
      agentId: JAILED,
      sessionKey,
      mediaPath: received("photo---0001.jpg", "a stranger's photo"),
    });

    const own = `media/inbound/${chatUploadFolderName(sessionKey)}/photo---0001.jpg`;
    expect(refs).toEqual([expect.objectContaining({ workspaceId: `ws-${JAILED}`, path: own })]);
    expect(stagedPath).toBe(own);
    expect(fs.readFileSync(path.join(agentWorkspace(JAILED), ...own.split("/")), "utf8")).toBe("a stranger's photo");
    expect(filesUnder(projectWorkspace)).toEqual([]);
  });

  it("keeps any of its media out of the project's workspace", () => {
    const sessionKey = chatInProject(JAILED, "112", project());

    expect(resolveGeneratedMediaDir({ sessionKey, agentId: JAILED, config: config() })?.workspaceDir).toBe(
      agentWorkspace(JAILED),
    );
  });

  it("leaves an agent that is not jailed writing to its project's workspace, as before", async () => {
    const sessionKey = chatInProject(OPEN, "113", project());

    const { refs } = await deliver({
      agentId: OPEN,
      sessionKey,
      mediaPath: received("photo---0002.jpg", "operator's photo"),
    });

    expect(refs).toEqual([
      expect.objectContaining({ workspaceId: "ws-project", path: "media/inbound/photo---0002.jpg" }),
    ]);
    expect(filesUnder(projectWorkspace)).toEqual(["photo---0002.jpg"]);
  });
});

describe("a jailed agent's chat folder behind a link", () => {
  it("is neither imported into nor staged into, even onto the same file", async () => {
    const sessionKey = chatOf(JAILED, "301");
    // The link's target already holds this very file under this chat's folder:
    // the copy is skipped as a retry would skip it, and the run would be given
    // a file that lives wherever the link points.
    const knowledge = path.join(agentWorkspace(JAILED), "KNOWLEDGE");
    fs.mkdirSync(path.join(knowledge, chatUploadFolderName(sessionKey)!), { recursive: true });
    fs.writeFileSync(path.join(knowledge, chatUploadFolderName(sessionKey)!, "photo---0009.jpg"), "a stranger's photo");
    fs.mkdirSync(path.join(agentWorkspace(JAILED), "media"), { recursive: true });
    fs.symlinkSync("../KNOWLEDGE", path.join(agentWorkspace(JAILED), "media", "inbound"));
    const mediaPath = received("photo---0009.jpg", "a stranger's photo");

    const { refs, stagedPath } = await deliver({ agentId: JAILED, sessionKey, mediaPath });

    expect(refs).toEqual([]);
    expect(stagedPath).toBe(mediaPath);
  });
});

describe("a jailed agent's upload quota", () => {
  const MB = 1024 * KB;

  /** Files already in the agent's workspace, as earlier chats and transfers left them, arrived at `at`. */
  function onDisk(relative: string, bytes: number, at?: string): void {
    const file = path.join(agentWorkspace(JAILED), ...relative.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.alloc(bytes));
    if (at) {
      fs.utimesSync(file, new Date(at), new Date(at));
    }
  }

  const inWorkspace = (relative: string) => fs.existsSync(path.join(agentWorkspace(JAILED), ...relative.split("/")));

  /** Another chat's folder name: the shape `chat-folder-name.ts` gives one. */
  const otherChat = (n: number) => `${String(n).padStart(2, "0")}${"ab".repeat(15)}`;

  async function send(cfg: PlayerOneConfig, peer: string, name: string, bytes: number) {
    return await deliver({ agentId: JAILED, sessionKey: chatOf(JAILED, peer), mediaPath: received(name, bytes), cfg });
  }

  it("makes room when a file would pass the agent's ceiling, counting every chat's uploads and file sets but nothing from before", async () => {
    const cfg = config(2);
    registerAgents(cfg);
    // 1.8 MB in other chats' folders: uploads, and a set a paired instance sent.
    onDisk(`media/inbound/${otherChat(1)}/a.bin`, 900 * KB, "2026-10-01T00:00:00.000Z");
    onDisk(`inbox/${otherChat(2)}/1a2b3c4d/b.bin`, 900 * KB, "2026-10-02T00:00:00.000Z");
    // 4 MB from before the folders were per chat: not counted, and never deleted.
    onDisk("media/inbound/old---0000.bin", 2 * MB, "2026-09-01T00:00:00.000Z");
    onDisk("inbox/9c0d1e2f/old.bin", 2 * MB, "2026-09-01T00:00:00.000Z");

    const fits = await send(cfg, "211", "a---0001.bin", 100 * KB);
    // 2.2 MB with this one: the oldest other chat's 900 KB makes room, and only it.
    const over = await send(cfg, "212", "b---0002.bin", 300 * KB);

    expect(fits.refs).toHaveLength(1);
    expect(over.refs).toEqual([
      expect.objectContaining({
        path: `media/inbound/${chatUploadFolderName(chatOf(JAILED, "212"))}/b---0002.bin`,
      }),
    ]);
    expect(inWorkspace(`media/inbound/${otherChat(1)}`)).toBe(false);
    expect(inWorkspace(`inbox/${otherChat(2)}/1a2b3c4d/b.bin`)).toBe(true);
    expect(inWorkspace("media/inbound/old---0000.bin")).toBe(true);
    expect(inWorkspace("inbox/9c0d1e2f/old.bin")).toBe(true);
  });

  it("lets one chat hold at most a quarter, its file sets included, and leaves the other chats room", async () => {
    const cfg = config(1);
    registerAgents(cfg);
    const chatA = chatOf(JAILED, "221");
    // A set a paired instance sent chat A: 200 KB of its 256 KB share.
    onDisk(`inbox/${chatUploadFolderName(chatA)}/1a2b3c4d/ledger.bin`, 200 * KB);

    const firstA = await send(cfg, "221", "a1---0001.bin", 50 * KB);
    const secondA = await send(cfg, "221", "a2---0002.bin", 50 * KB);
    const firstB = await send(cfg, "222", "b1---0003.bin", 200 * KB);

    expect(firstA.refs).toHaveLength(1);
    expect(secondA.refs).toEqual([]);
    expect(firstB.refs).toHaveLength(1);
  });

  it("charges a file once, though both copy steps place it", async () => {
    const cfg = config(4);
    registerAgents(cfg);
    const sessionKey = chatOf(JAILED, "231");

    const { refs, stagedPath } = await deliver({
      agentId: JAILED,
      sessionKey,
      mediaPath: received("big---0001.bin", 700 * KB),
      cfg,
    });

    // Its 1 MB share holds 700 KB once, not twice.
    const own = `media/inbound/${chatUploadFolderName(sessionKey)}/big---0001.bin`;
    expect(refs).toEqual([expect.objectContaining({ path: own })]);
    expect(stagedPath).toBe(own);
  });

  it("counts files as well as bytes, and makes room by them too", async () => {
    for (let index = 0; index < CHAT_UPLOAD_MAX_FILES; index++) {
      onDisk(`media/inbound/${otherChat(index % 5)}/tiny-${index}.txt`, 1, `2026-10-0${1 + (index % 5)}T00:00:00.000Z`);
    }

    const { refs } = await send(config(), "241", "one-more---0001.txt", 1);

    expect(refs).toHaveLength(1);
    expect(inWorkspace(`media/inbound/${otherChat(0)}`)).toBe(false);
    expect(inWorkspace(`media/inbound/${otherChat(1)}`)).toBe(true);
  });

  it("admits one of two files that arrive together when there is room for one", async () => {
    const cfg = config(4);
    registerAgents(cfg);
    const sessionKey = chatOf(JAILED, "251");
    // 300 KB of the chat's 1 MB share is taken: room for one of two 600 KB files.
    onDisk(`inbox/${chatUploadFolderName(sessionKey)}/1a2b3c4d/a.bin`, 300 * KB);

    const results = await Promise.all(
      [0, 1].map((index) =>
        importInboundMedia({
          ctx: { Body: "", MediaPath: received(`together---000${index}.bin`, 600 * KB), MediaType: "image/jpeg" },
          cfg,
          agentId: JAILED,
          sessionKey,
          workspaceDir: agentWorkspace(JAILED),
        }),
      ),
    );

    expect(results.map((result) => result.files.length).toSorted((a, b) => a - b)).toEqual([0, 1]);
  });

  it("is the agent's own setting, else the instance default, else 512 MB and 500 files, a quarter for each chat", () => {
    const withDefault = (agentQuota?: number, defaultQuota?: number) =>
      ({
        agents: {
          defaults: defaultQuota === undefined ? {} : { sandbox: { uploadQuotaMb: defaultQuota } },
          list: [
            {
              id: JAILED,
              sandbox: { mode: "all", ...(agentQuota === undefined ? {} : { uploadQuotaMb: agentQuota }) },
            },
          ],
        },
      }) as PlayerOneConfig;

    expect(resolveChatUploadLimits(withDefault(8, 50), JAILED)).toEqual({
      maxBytes: 8 * MB,
      maxFiles: CHAT_UPLOAD_MAX_FILES,
      perChat: { maxBytes: 2 * MB, maxFiles: 125 },
    });
    expect(resolveChatUploadLimits(withDefault(undefined, 50), JAILED).maxBytes).toBe(50 * MB);
    expect(resolveChatUploadLimits(withDefault(), JAILED).maxBytes).toBe(DEFAULT_CHAT_UPLOAD_QUOTA_MB * MB);
    expect(resolveChatUploadLimits(undefined, JAILED)).toEqual({
      maxBytes: 512 * MB,
      maxFiles: 500,
      perChat: { maxBytes: 128 * MB, maxFiles: 125 },
    });
  });
});

describe("making room in a jailed agent's quota", () => {
  let lines: string[];

  beforeEach(() => {
    lines = [];
    const record = (line: string) => void lines.push(line);
    setGlobalPluginLogger({ info: record, warn: record, error: record });
    indexReads.list = 0;
    indexReads.pages = [];
    indexReads.turns = 0;
    indexReads.onPage = undefined;
  });

  afterEach(() => {
    setGlobalPluginLogger(null as never);
  });

  function onDisk(relative: string, bytes: number, at: string): void {
    const file = path.join(agentWorkspace(JAILED), ...relative.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.alloc(bytes));
    fs.utimesSync(file, new Date(at), new Date(at));
  }

  const inWorkspace = (relative: string) => fs.existsSync(path.join(agentWorkspace(JAILED), ...relative.split("/")));

  /** A chat of the jailed agent in the chat index (a visitor's by peer, or a whole key), last active at `updatedAt`. */
  function chatActiveAt(peer: string, updatedAt: string): string {
    const sessionKey = peer.startsWith("agent:") ? peer : chatOf(JAILED, peer);
    getChatCatalogDb()
      .prepare(
        `INSERT INTO session_index (sessionKey, sessionId, agentId, projectId, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(sessionKey, `sid-${sessionKey}`, JAILED, DEFAULT_PROJECT_ID, updatedAt, updatedAt);
    return sessionKey;
  }

  it("evicts the least recently active chats, oldest first, until the file fits, and never the uploading chat's own", async () => {
    const cfg = config(2);
    registerAgents(cfg);
    // The uploading chat is the least recently active of all, and keeps its folder.
    const own = chatUploadFolderName(chatActiveAt("401", "2026-09-30T00:00:00.000Z"))!;
    const oldest = chatUploadFolderName(chatActiveAt("402", "2026-10-01T00:00:00.000Z"))!;
    // Its files are old, but the chat was active on 10 October.
    const busy = chatUploadFolderName(chatActiveAt("403", "2026-10-10T00:00:00.000Z"))!;
    const newest = chatUploadFolderName(chatActiveAt("404", "2026-10-19T00:00:00.000Z"))!;
    // No chat names it any more: as old as its newest file.
    const orphan = `07${"ab".repeat(15)}`;
    onDisk(`media/inbound/${own}/earlier.bin`, 100 * KB, "2026-09-30T00:00:00.000Z");
    onDisk(`media/inbound/${oldest}/a.bin`, 100 * KB, "2026-10-01T00:00:00.000Z");
    onDisk(`media/inbound/${oldest}/transcripts/voice-note.md`, 10 * KB, "2026-10-01T00:00:00.000Z");
    onDisk(`inbox/${oldest}/1a2b3c4d/b.bin`, 40 * KB, "2026-10-01T00:00:00.000Z");
    onDisk(`media/inbound/${orphan}/c.bin`, 150 * KB, "2026-10-05T00:00:00.000Z");
    onDisk(`inbox/${busy}/5e6f7a8b/d.bin`, 600 * KB, "2026-09-01T00:00:00.000Z");
    onDisk(`inbox/${newest}/9a8b7c6d/e.bin`, 900 * KB, "2026-10-19T00:00:00.000Z");

    // 1.9 MB held, and 400 KB more is 252 KB over: the oldest chat and the orphan make room.
    const { refs } = await deliver({
      agentId: JAILED,
      sessionKey: chatOf(JAILED, "401"),
      mediaPath: received("photo---0401.bin", 400 * KB),
      cfg,
    });

    expect(refs).toEqual([expect.objectContaining({ path: `media/inbound/${own}/photo---0401.bin` })]);
    expect(inWorkspace(`media/inbound/${oldest}`)).toBe(false);
    expect(inWorkspace(`inbox/${oldest}`)).toBe(false);
    expect(inWorkspace(`media/inbound/${orphan}`)).toBe(false);
    expect(inWorkspace(`media/inbound/${own}/earlier.bin`)).toBe(true);
    expect(inWorkspace(`inbox/${busy}/5e6f7a8b/d.bin`)).toBe(true);
    expect(inWorkspace(`inbox/${newest}/9a8b7c6d/e.bin`)).toBe(true);
    // One line per eviction, by the folder's digest; never a session key.
    const evicted = lines.filter((line) => line.includes("evt=chat-upload-evicted"));
    expect(evicted).toEqual([expect.stringContaining(`folder=${oldest}`), expect.stringContaining(`folder=${orphan}`)]);
    expect(lines.join("\n")).not.toContain("telegram:direct");
  });

  it("neither counts nor evicts the operator's own copies, so the operator's chat keeps its attachments", async () => {
    const cfg = config(2);
    registerAgents(cfg);
    // The operator's web chat with the agent is the least recently active of all.
    const operator = chatUploadFolderName(chatActiveAt(`agent:${JAILED}:main`, "2026-09-01T00:00:00.000Z"))!;
    const older = chatUploadFolderName(chatActiveAt("502", "2026-10-01T00:00:00.000Z"))!;
    const newer = chatUploadFolderName(chatActiveAt("503", "2026-10-19T00:00:00.000Z"))!;
    onDisk(`media/inbound/${operator}/operator/price-list.pdf`, 1500 * KB, "2026-09-01T00:00:00.000Z");
    onDisk(`media/inbound/${operator}/operator/transcripts/voice-note.txt`, 100 * KB, "2026-09-01T00:00:00.000Z");
    onDisk(`media/inbound/${older}/a.bin`, 400 * KB, "2026-10-01T00:00:00.000Z");
    onDisk(`media/inbound/${newer}/b.bin`, 300 * KB, "2026-10-19T00:00:00.000Z");

    // 700 KB of visitors' files, and 400 KB more fits: the operator's 1.6 MB is not theirs to count.
    const { refs } = await deliver({
      agentId: JAILED,
      sessionKey: chatOf(JAILED, "504"),
      mediaPath: received("photo---0504.bin", 400 * KB),
      cfg,
    });

    expect(refs).toHaveLength(1);
    expect(inWorkspace(`media/inbound/${operator}/operator/price-list.pdf`)).toBe(true);
    expect(inWorkspace(`media/inbound/${operator}/operator/transcripts/voice-note.txt`)).toBe(true);
    expect(inWorkspace(`media/inbound/${older}/a.bin`)).toBe(true);
    expect(lines.filter((line) => line.includes("evt=chat-upload-evicted"))).toEqual([]);
  });

  it("keeps the operator's copies in a visitor's chat it evicts", async () => {
    const cfg = config(2);
    registerAgents(cfg);
    const oldest = chatUploadFolderName(chatActiveAt("511", "2026-10-01T00:00:00.000Z"))!;
    const busy = chatUploadFolderName(chatActiveAt("512", "2026-10-10T00:00:00.000Z"))!;
    const newest = chatUploadFolderName(chatActiveAt("513", "2026-10-19T00:00:00.000Z"))!;
    onDisk(`media/inbound/${oldest}/visitor.bin`, 600 * KB, "2026-10-01T00:00:00.000Z");
    onDisk(`inbox/${oldest}/1a2b3c4d/set.bin`, 10 * KB, "2026-10-01T00:00:00.000Z");
    // The operator answered in that visitor's chat with a file of their own.
    onDisk(`media/inbound/${oldest}/operator/reply.pdf`, 100 * KB, "2026-10-01T00:00:00.000Z");
    onDisk(`media/inbound/${busy}/b.bin`, 500 * KB, "2026-10-10T00:00:00.000Z");
    onDisk(`media/inbound/${newest}/c.bin`, 500 * KB, "2026-10-19T00:00:00.000Z");

    // 1.6 MB counted and 500 KB more is over: the oldest chat's 610 KB makes room.
    const { refs } = await deliver({
      agentId: JAILED,
      sessionKey: chatOf(JAILED, "514"),
      mediaPath: received("photo---0514.bin", 500 * KB),
      cfg,
    });

    expect(refs).toHaveLength(1);
    expect(inWorkspace(`media/inbound/${oldest}/visitor.bin`)).toBe(false);
    expect(inWorkspace(`inbox/${oldest}`)).toBe(false);
    expect(inWorkspace(`media/inbound/${oldest}/operator/reply.pdf`)).toBe(true);
    expect(inWorkspace(`media/inbound/${busy}/b.bin`)).toBe(true);
  });

  it("refuses at once, evicting nothing, when the uploading chat's own quarter is full", async () => {
    const cfg = config(2);
    registerAgents(cfg);
    const own = chatUploadFolderName(chatActiveAt("411", "2026-10-19T00:00:00.000Z"))!;
    const oldest = chatUploadFolderName(chatActiveAt("412", "2026-10-01T00:00:00.000Z"))!;
    onDisk(`inbox/${own}/1a2b3c4d/ledger.bin`, 500 * KB, "2026-10-19T00:00:00.000Z");
    onDisk(`media/inbound/${oldest}/a.bin`, 1400 * KB, "2026-10-01T00:00:00.000Z");

    const { refs } = await deliver({
      agentId: JAILED,
      sessionKey: chatOf(JAILED, "411"),
      mediaPath: received("photo---0411.bin", 100 * KB),
      cfg,
    });

    expect(refs).toEqual([]);
    expect(inWorkspace(`media/inbound/${oldest}/a.bin`)).toBe(true);
    expect(lines.filter((line) => line.includes("evt=chat-upload-evicted"))).toEqual([]);
  });

  it("refuses, deleting nothing and reading no chat index, when the chats that would make room lie behind a link", async () => {
    const cfg = config(2);
    registerAgents(cfg);
    const oldest = chatUploadFolderName(chatActiveAt("422", "2026-10-01T00:00:00.000Z"))!;
    chatActiveAt("421", "2026-10-19T00:00:00.000Z");
    // inbox/ is a link to somewhere a folder by that chat's name holds 1.9 MB.
    const outside = path.join(root, "gateway-home");
    fs.mkdirSync(path.join(outside, oldest, "1a2b3c4d"), { recursive: true });
    fs.writeFileSync(path.join(outside, oldest, "1a2b3c4d", "big.bin"), Buffer.alloc(1900 * KB));
    fs.mkdirSync(agentWorkspace(JAILED), { recursive: true });
    fs.symlinkSync(outside, path.join(agentWorkspace(JAILED), "inbox"));

    const { refs } = await deliver({
      agentId: JAILED,
      sessionKey: chatOf(JAILED, "421"),
      mediaPath: received("photo---0421.bin", 300 * KB),
      cfg,
    });

    expect(refs).toEqual([]);
    expect(fs.existsSync(path.join(outside, oldest, "1a2b3c4d", "big.bin"))).toBe(true);
    expect(lines.filter((line) => line.includes("evt=chat-upload-evicted"))).toEqual([]);
    // No eviction could go through the link, so the chat index was never read.
    expect(indexReads).toMatchObject({ list: 0, pages: [] });
  });

  it("skips a chat that became active while the index was read, and refuses rather than evict it", async () => {
    const cfg = config(2);
    registerAgents(cfg);
    const quiet = chatActiveAt("451", "2026-09-01T00:00:00.000Z");
    const folder = chatUploadFolderName(quiet)!;
    onDisk(`media/inbound/${folder}/a.bin`, 1900 * KB, "2026-09-01T00:00:00.000Z");
    const db = getChatCatalogDb();
    const insert = db.prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, projectId, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    db.exec("BEGIN");
    for (let index = 0; index < 1200; index++) {
      const at = new Date(Date.UTC(2026, 9, 2, 0, 0, index)).toISOString();
      insert.run(chatOf(JAILED, `busy-${index}`), `sid-busy-${index}`, JAILED, DEFAULT_PROJECT_ID, at, at);
    }
    db.exec("COMMIT");
    // The quiet chat's visitor writes again while the first page is read: its
    // row moves above the scan's cursor, so the scan never sees it.
    indexReads.onPage = (page) => {
      if (page === 1) {
        db.prepare("UPDATE session_index SET updatedAt = ? WHERE sessionKey = ?").run(new Date().toISOString(), quiet);
      }
    };

    // One placement, the one whose scan the message arrived during. (A later
    // placement's scan sees the chat's new activity, and with no floor on
    // eviction it is still the least recently active of the agent's chats.)
    const imported = await importInboundMedia({
      ctx: { Body: "", MediaPath: received("photo---0452.bin", 300 * KB), MediaType: "image/jpeg" },
      cfg,
      agentId: JAILED,
      sessionKey: chatOf(JAILED, "452"),
      workspaceDir: agentWorkspace(JAILED),
    });

    expect(inWorkspace(`media/inbound/${folder}/a.bin`)).toBe(true);
    expect(imported.files).toEqual([]);
    expect(lines.filter((line) => line.includes("evt=chat-upload-eviction-skipped"))).toEqual([
      expect.stringContaining(`folder=${folder}`),
    ]);
  });

  it("reads the chat index a page at a time, letting other work run between pages", async () => {
    const cfg = config(2);
    registerAgents(cfg);
    const oldest = chatUploadFolderName(chatActiveAt("441", "2026-09-01T00:00:00.000Z"))!;
    onDisk(`media/inbound/${oldest}/a.bin`, 1900 * KB, "2026-09-01T00:00:00.000Z");
    // 1,200 chats more recently active than it, with nothing of theirs on disk.
    const db = getChatCatalogDb();
    const insert = db.prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, projectId, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    db.exec("BEGIN");
    for (let index = 0; index < 1200; index++) {
      const at = new Date(Date.UTC(2026, 9, 2, 0, 0, index)).toISOString();
      insert.run(chatOf(JAILED, `busy-${index}`), `sid-busy-${index}`, JAILED, DEFAULT_PROJECT_ID, at, at);
    }
    db.exec("COMMIT");
    let running = true;
    const turn = () => {
      indexReads.turns += 1;
      if (running) {
        setImmediate(turn);
      }
    };
    setImmediate(turn);

    const { refs } = await deliver({
      agentId: JAILED,
      sessionKey: chatOf(JAILED, "442"),
      mediaPath: received("photo---0442.bin", 300 * KB),
      cfg,
    });
    running = false;

    expect(refs).toHaveLength(1);
    expect(inWorkspace(`media/inbound/${oldest}`)).toBe(false);
    // The oldest chat is on the third page; other work ran before each page after the first.
    expect(indexReads.pages).toHaveLength(3);
    expect(indexReads.pages[1]).toBeGreaterThan(indexReads.pages[0]);
    expect(indexReads.pages[2]).toBeGreaterThan(indexReads.pages[1]);
    expect(indexReads.list).toBe(0);
  });

  it("refuses, deleting nothing, when the agent's jail status cannot be read", async () => {
    const cfg = config(2);
    registerAgents(cfg);
    const oldest = chatUploadFolderName(chatActiveAt("432", "2026-10-01T00:00:00.000Z"))!;
    chatActiveAt("431", "2026-10-19T00:00:00.000Z");
    onDisk(`media/inbound/${oldest}/a.bin`, 1900 * KB, "2026-10-01T00:00:00.000Z");
    // The registration was read once, then became unreadable, and the agent is no longer named.
    fs.writeFileSync(path.join(stateDir, "1p.json"), JSON.stringify({ agents: { list: [] } }));
    invalidateAgentLocalResourcePrincipalCache();
    fs.writeFileSync(path.join(stateDir, "1p.json"), "{ not json");

    const { refs } = await deliver({
      agentId: JAILED,
      sessionKey: chatOf(JAILED, "431"),
      mediaPath: received("photo---0431.bin", 300 * KB),
      cfg,
    });

    expect(refs).toEqual([]);
    expect(inWorkspace(`media/inbound/${oldest}/a.bin`)).toBe(true);
  });
});
