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

describe("a jailed agent's upload quota", () => {
  it("refuses the file that would pass the agent's ceiling, counting every chat but not the old shared folder", async () => {
    const cfg = config(1);
    registerAgents(cfg);
    // 2 MB of flat files from before the change: over the 1 MB ceiling on
    // their own, and not counted, because nothing adds to them any more.
    const legacy = path.join(agentWorkspace(JAILED), "media", "inbound", "old---0000.bin");
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, Buffer.alloc(2 * 1024 * KB));
    const chatA = chatOf(JAILED, "211");
    const chatB = chatOf(JAILED, "212");

    const first = await deliver({
      agentId: JAILED,
      sessionKey: chatA,
      mediaPath: received("a---0001.bin", 600 * KB),
      cfg,
    });
    const secondPath = received("b---0002.bin", 600 * KB);
    const second = await deliver({ agentId: JAILED, sessionKey: chatB, mediaPath: secondPath, cfg });

    expect(first.refs).toHaveLength(1);
    expect(second.refs).toEqual([]);
    // Not staged: the message keeps the media-store path, as a file too large to stage does.
    expect(second.stagedPath).toBe(secondPath);
    expect(filesUnder(path.join(agentWorkspace(JAILED), "media", "inbound", chatUploadFolderName(chatB)!))).toEqual([]);
    expect(fs.existsSync(legacy)).toBe(true);
  });

  it("charges a file once, though both copy steps place it", async () => {
    const cfg = config(1);
    registerAgents(cfg);
    const sessionKey = chatOf(JAILED, "221");

    const { refs, stagedPath } = await deliver({
      agentId: JAILED,
      sessionKey,
      mediaPath: received("big---0001.bin", 700 * KB),
      cfg,
    });

    const own = `media/inbound/${chatUploadFolderName(sessionKey)}/big---0001.bin`;
    expect(refs).toEqual([expect.objectContaining({ path: own })]);
    expect(stagedPath).toBe(own);
  });

  it("counts files as well as bytes", async () => {
    const crowded = path.join(agentWorkspace(JAILED), "media", "inbound", "0123456789abcdef");
    fs.mkdirSync(crowded, { recursive: true });
    for (let index = 0; index < CHAT_UPLOAD_MAX_FILES; index++) {
      fs.writeFileSync(path.join(crowded, `tiny-${index}.txt`), "x");
    }

    const { refs } = await deliver({
      agentId: JAILED,
      sessionKey: chatOf(JAILED, "231"),
      mediaPath: received("one-more---0001.txt", "x"),
    });

    expect(refs).toEqual([]);
  });

  it("admits one of two files that arrive together when there is room for one", async () => {
    const cfg = config(1);
    registerAgents(cfg);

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

  it("is the agent's own setting, else the instance default, else 512 MB and 500 files", () => {
    const MB = 1024 * KB;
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

    expect(resolveChatUploadLimits(withDefault(5, 50), JAILED)).toEqual({
      maxBytes: 5 * MB,
      maxFiles: CHAT_UPLOAD_MAX_FILES,
    });
    expect(resolveChatUploadLimits(withDefault(undefined, 50), JAILED).maxBytes).toBe(50 * MB);
    expect(resolveChatUploadLimits(withDefault(), JAILED).maxBytes).toBe(DEFAULT_CHAT_UPLOAD_QUOTA_MB * MB);
    expect(resolveChatUploadLimits(undefined, JAILED)).toEqual({ maxBytes: 512 * MB, maxFiles: 500 });
  });
});
