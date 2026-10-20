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

  /** Files already in the agent's workspace, as earlier chats and transfers left them. */
  function onDisk(relative: string, bytes: number): void {
    const file = path.join(agentWorkspace(JAILED), ...relative.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.alloc(bytes));
  }

  /** Another chat's folder name: the shape `chat-folder-name.ts` gives one. */
  const otherChat = (n: number) => `${String(n).padStart(2, "0")}${"ab".repeat(15)}`;

  async function send(cfg: PlayerOneConfig, peer: string, name: string, bytes: number) {
    return await deliver({ agentId: JAILED, sessionKey: chatOf(JAILED, peer), mediaPath: received(name, bytes), cfg });
  }

  it("refuses the file that would pass the agent's ceiling, counting every chat's uploads and file sets but nothing from before", async () => {
    const cfg = config(2);
    registerAgents(cfg);
    // 1.8 MB in other chats' folders: uploads, and a set a paired instance sent.
    onDisk(`media/inbound/${otherChat(1)}/a.bin`, 900 * KB);
    onDisk(`inbox/${otherChat(2)}/1a2b3c4d/b.bin`, 900 * KB);
    // 4 MB from before the folders were per chat: not counted.
    onDisk("media/inbound/old---0000.bin", 2 * MB);
    onDisk("inbox/9c0d1e2f/old.bin", 2 * MB);

    const fits = await send(cfg, "211", "a---0001.bin", 100 * KB);
    const secondPath = received("b---0002.bin", 300 * KB);
    const over = await deliver({ agentId: JAILED, sessionKey: chatOf(JAILED, "212"), mediaPath: secondPath, cfg });

    expect(fits.refs).toHaveLength(1);
    expect(over.refs).toEqual([]);
    // Not staged: the message keeps the media-store path, as a file too large to stage does.
    expect(over.stagedPath).toBe(secondPath);
    expect(
      filesUnder(path.join(agentWorkspace(JAILED), "media", "inbound", chatUploadFolderName(chatOf(JAILED, "212"))!)),
    ).toEqual([]);
    expect(fs.existsSync(path.join(agentWorkspace(JAILED), "media", "inbound", "old---0000.bin"))).toBe(true);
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

  it("counts files as well as bytes", async () => {
    for (let index = 0; index < CHAT_UPLOAD_MAX_FILES; index++) {
      onDisk(`media/inbound/${otherChat(index % 5)}/tiny-${index}.txt`, 1);
    }

    const { refs } = await send(config(), "241", "one-more---0001.txt", 1);

    expect(refs).toEqual([]);
  });

  it("admits one of two files that arrive together when there is room for one", async () => {
    const cfg = config(4);
    registerAgents(cfg);
    onDisk(`media/inbound/${otherChat(1)}/a.bin`, 3 * MB + 300 * KB);

    const results = await Promise.all(
      ["251", "252"].map((peer, index) =>
        importInboundMedia({
          ctx: { Body: "", MediaPath: received(`together---000${index}.bin`, 600 * KB), MediaType: "image/jpeg" },
          cfg,
          agentId: JAILED,
          sessionKey: chatOf(JAILED, peer),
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
