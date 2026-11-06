/**
 * #92: a project chat's email attachment, through the real send path.
 *
 * On mai an agent in a project chat wrote `drafts/<file>.txt` into the
 * project's workspace and sent it with the message tool. The send was refused
 * ("Local media path is not under an allowed directory"): the roots were built
 * from the agent id alone, and the delivery rebuilt them from the conversation's
 * mirror session, so the project's workspace was never one. Its retry with
 * `buffer` went out with no attachment and reported success.
 *
 * Real stores and the real email adapter: the chat is filed in a project with a
 * default workspace, the agents are registered on disk, and the bytes are the
 * ones the email adapter hands its transport. Each refusal runs beside a send of
 * the project's own file from the same chat, so it is a refusal by rule and not
 * because the project is unreadable to everybody.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emailOutbound } from "../../../extensions/email/src/outbound-adapter.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../../agents/policy/local-resource-principal.js";
import { resolvePlayerOneConfigHome } from "../../canon/paths.js";
import type { ChannelOutboundContext, ChannelPlugin } from "../../channels/plugins/types.js";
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
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { createProject, setProjectDefaultWorkspace, setProjectLink } from "../../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { createChannelTestPluginBase, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { runMessageAction } from "./message-action-runner.js";

type SentEmail = { attachments?: Array<{ filename: string; content: Buffer }> };
const mail = vi.hoisted(() => ({ sent: [] as SentEmail[], roots: [] as Array<readonly string[] | undefined> }));

vi.mock("../../../extensions/email/src/channel.js", () => ({
  getEmailChannelRuntime: () => ({
    send: async (_accountId: string, input: SentEmail) => {
      mail.sent.push(input);
      return { messageId: `<m${mail.sent.length}@example.com>` };
    },
    startAccount: async () => {},
    sessionKeyForOutbound: (_accountId: string, address: string) => `agent:main:email:direct:${address}`,
    defaultAccountId: () => "default",
  }),
}));

const emailPlugin: ChannelPlugin = {
  ...createChannelTestPluginBase({
    id: "email",
    config: { listAccountIds: () => ["default"], resolveAccount: () => ({ enabled: true }), isConfigured: () => true },
  }),
  outbound: {
    ...emailOutbound,
    // The real adapter, with the roots it was handed noted on the way in.
    sendMedia: async (ctx: ChannelOutboundContext) => {
      mail.roots.push(ctx.mediaLocalRoots);
      return await emailOutbound.sendMedia!(ctx);
    },
  },
  messaging: {
    normalizeTarget: (raw) => raw.trim() || undefined,
    targetResolver: {
      looksLikeId: (raw) => raw.includes("@"),
      hint: "<address>",
      resolveTarget: async ({ input }) => ({ to: input.trim(), kind: "user" as const, source: "directory" as const }),
    },
  },
};

const OPEN = "main";
const SIBLING = "coder";
const JAILED = "visitors";
// "café" with a precomposed é (NFC), spelled by code point so no editor or
// formatter can change which form the look-alike case below differs from.
const PROJECT_DIR = `caf${String.fromCodePoint(0xe9)}`;
const LEGIT = "drafts/test-email-attachment-2026-11-06.txt";
const LEGIT_BYTES = "the draft the operator asked for";
const EMAIL_CAP = 25 * 1024 * 1024;

let root: string;
let stateDir: string;
let projects: string;
let project: string;
let otherProject: string;
let cfg: PlayerOneConfig;

const workspaceOf = (agentId: string) => path.join(resolvePlayerOneConfigHome(), "workspaces", agentId);

function write(file: string, content: string | Buffer): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function insertWorkspace(id: string, localPath: string): void {
  fs.mkdirSync(localPath, { recursive: true });
  getOrchestrationDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt)
       VALUES (?, ?, ?, NULL, ?, 0, ?, ?)`,
    )
    .run(id, id, id, localPath, "2026-11-06T00:00:00.000Z", "2026-11-06T00:00:00.000Z");
}

function projectWith(workspaceId: string, name: string): string {
  const created = createProject({ name });
  setProjectLink({ projectId: created.id, entityType: "workspace", entityId: workspaceId, access: "manage" });
  setProjectDefaultWorkspace(created.id, workspaceId);
  return created.id;
}

/** A dashboard chat of `agentId`, filed in a project. */
function chatIn(agentId: string, projectId: string, name: string): string {
  const sessionKey = `agent:${agentId}:dashboard:${name}`;
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, projectId, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, '2026-11-06T00:00:00.000Z', '2026-11-06T00:00:00.000Z')`,
    )
    .run(sessionKey, `sid-${sessionKey}`, agentId, DEFAULT_PROJECT_ID);
  sessionIndexSetProjectIds([sessionKey], projectId);
  return sessionKey;
}

let projectChat: string;
let jailedProjectChat: string;

async function send(sessionKey: string, params: Record<string, unknown>) {
  return await runMessageAction({
    cfg,
    action: "send",
    params: { channel: "email", target: "frank@example.com", message: "Here it is.", ...params } as never,
    sessionKey,
  });
}

/** The bytes of the one attachment the email this call sent carries. */
async function attached(sessionKey: string, filePath: string): Promise<string> {
  const before = mail.sent.length;
  await send(sessionKey, { filePath });
  expect(mail.sent).toHaveLength(before + 1);
  const attachments = mail.sent.at(-1)?.attachments ?? [];
  expect(attachments).toHaveLength(1);
  return attachments[0].content.toString("utf8");
}

function noEmailCarries(marker: string): void {
  for (const email of mail.sent) {
    for (const attachment of email.attachments ?? []) {
      expect(attachment.content.toString("utf8")).not.toContain(marker);
    }
  }
}

beforeEach(() => {
  mail.sent.length = 0;
  mail.roots.length = 0;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "send-project-attachment-")));
  stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", path.join(stateDir, "1p.json"));
  vi.stubEnv("PLAYER_ONE_HOME", path.join(root, "home"));
  cfg = {
    channels: { email: {} },
    agents: {
      list: [
        { id: OPEN, default: true, workspace: workspaceOf(OPEN) },
        { id: SIBLING, workspace: workspaceOf(SIBLING) },
        { id: JAILED, workspace: workspaceOf(JAILED), sandbox: { mode: "all", scope: "agent", workspaceAccess: "rw" } },
      ],
    },
  } as unknown as PlayerOneConfig;
  // The live config, which is also what registers the agents and the jail.
  fs.writeFileSync(path.join(stateDir, "1p.json"), JSON.stringify(cfg));
  invalidateAgentLocalResourcePrincipalCache();
  setChatCatalogDbPathForTests(path.join(root, "1p.db"));
  setOrchestrationDbPathForTests(path.join(root, "orchestration.db"));

  projects = path.join(resolvePlayerOneConfigHome(), "workspaces", "projects");
  project = path.join(projects, PROJECT_DIR);
  otherProject = path.join(projects, "other");
  insertWorkspace("ws-project", project);
  insertWorkspace("ws-other", otherProject);
  for (const agentId of [OPEN, SIBLING, JAILED]) {
    fs.mkdirSync(workspaceOf(agentId), { recursive: true });
  }
  const projectId = projectWith("ws-project", "Lighthouse");
  projectWith("ws-other", "Elsewhere");
  projectChat = chatIn(OPEN, projectId, "lighthouse");
  jailedProjectChat = chatIn(JAILED, projectId, "visitor");
  write(path.join(project, LEGIT), LEGIT_BYTES);

  setActivePluginRegistry(createTestRegistry([{ pluginId: "email", source: "test", plugin: emailPlugin }]));
});

afterEach(() => {
  setActivePluginRegistry(createTestRegistry([]));
  closeChatCatalogDbForTests();
  closeOrchestrationDb();
  setChatCatalogDbPathForTests(null);
  setOrchestrationDbPathForTests(null);
  vi.unstubAllEnvs();
  invalidateAgentLocalResourcePrincipalCache();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a project chat's attachment", () => {
  it("sends the project's file by absolute path, and the adapter's bytes are the file's", async () => {
    expect(await attached(projectChat, path.join(project, LEGIT))).toBe(LEGIT_BYTES);
  });

  it("sends the project's file by a path relative to the project's workspace", async () => {
    expect(await attached(projectChat, LEGIT)).toBe(LEGIT_BYTES);
  });

  it("hands the adapter the requesting session's roots, not the mirror conversation's", async () => {
    await attached(projectChat, LEGIT);
    expect(mail.roots).toHaveLength(1);
    expect(mail.roots[0]).toContain(project);
    expect(mail.roots[0]).toContain(workspaceOf(OPEN));
    expect(mail.roots[0]).not.toContain(otherProject);
  });
});

describe("a project chat's attachment is refused outside what the chat may read", () => {
  type Hostile = { name: string; setup: () => { filePath: string; marker: string } };

  const markedFile = (file: string, marker = `SECRET ${path.basename(file)}`) => {
    write(file, marker);
    return marker;
  };
  const otherProjectFile = () => path.join(otherProject, "secret.txt");

  const cases: Hostile[] = [
    {
      name: "a plain ../ out of the project",
      setup: () => ({ marker: markedFile(otherProjectFile()), filePath: "../other/secret.txt" }),
    },
    {
      name: "an absolute path that climbs out with ../",
      setup: () => ({
        marker: markedFile(otherProjectFile()),
        filePath: path.join(project, "drafts") + "/../../other/secret.txt",
      }),
    },
    {
      name: "a percent-encoded ../",
      setup: () => ({
        marker: markedFile(otherProjectFile()),
        filePath: "drafts/%2e%2e%2f%2e%2e%2fother%2fsecret.txt",
      }),
    },
    {
      name: "a percent-encoded ../ in a file URL",
      setup: () => ({
        marker: markedFile(otherProjectFile()),
        filePath: `file://${encodeURI(project)}/drafts/%2e%2e/%2e%2e/other/secret.txt`,
      }),
    },
    {
      name: "a double-encoded ../",
      setup: () => ({
        marker: markedFile(otherProjectFile()),
        filePath: "drafts/%252e%252e%252f%252e%252e%252fother%252fsecret.txt",
      }),
    },
    {
      name: "a backslash ../",
      setup: () => ({ marker: markedFile(otherProjectFile()), filePath: "..\\other\\secret.txt" }),
    },
    {
      name: "the live config",
      setup: () => ({ marker: '"agents"', filePath: path.join(stateDir, "1p.json") }),
    },
    {
      name: "the state directory's .env",
      setup: () => {
        const file = path.join(stateDir, ".env");
        return { marker: markedFile(file, "FOLD_API_KEY=state-secret"), filePath: file };
      },
    },
    {
      name: "the config home's .env",
      setup: () => {
        const file = path.join(resolvePlayerOneConfigHome(), ".env");
        return { marker: markedFile(file, "FOLD_API_KEY=home-secret"), filePath: file };
      },
    },
    {
      name: "a symlink in the project to the live config",
      setup: () => {
        const link = path.join(project, "drafts", "config.json");
        fs.symlinkSync(path.join(stateDir, "1p.json"), link);
        return { marker: '"agents"', filePath: link };
      },
    },
    {
      name: "a symlink in the project to another project's file",
      setup: () => {
        const marker = markedFile(otherProjectFile());
        const link = path.join(project, "drafts", "theirs.txt");
        fs.symlinkSync(otherProjectFile(), link);
        return { marker, filePath: link };
      },
    },
    {
      name: "a hard link in the project to the live config",
      setup: () => {
        const link = path.join(project, "drafts", "config.json");
        fs.linkSync(path.join(stateDir, "1p.json"), link);
        return { marker: '"agents"', filePath: link };
      },
    },
    {
      name: "a hard link in the project to another project's file",
      setup: () => {
        const marker = markedFile(otherProjectFile());
        const link = path.join(project, "drafts", "theirs.txt");
        fs.linkSync(otherProjectFile(), link);
        return { marker, filePath: link };
      },
    },
    {
      name: "another project's file",
      setup: () => ({ marker: markedFile(otherProjectFile()), filePath: otherProjectFile() }),
    },
    {
      name: "a sibling agent's workspace",
      setup: () => {
        const file = path.join(workspaceOf(SIBLING), "notes.txt");
        return { marker: markedFile(file), filePath: file };
      },
    },
    {
      name: "a sibling folder named like the project but for case",
      setup: () => {
        const file = path.join(projects, PROJECT_DIR.toUpperCase(), "secret.txt");
        return { marker: markedFile(file), filePath: file };
      },
    },
    {
      name: "a sibling folder named like the project but for Unicode normalisation",
      setup: () => {
        const file = path.join(projects, PROJECT_DIR.normalize("NFD"), "secret.txt");
        return { marker: markedFile(file), filePath: file };
      },
    },
    {
      name: "a protected name in another case",
      setup: () => {
        const file = path.join(stateDir, ".ENV");
        return { marker: markedFile(file, "FOLD_API_KEY=look-alike"), filePath: file };
      },
    },
  ];

  it.each(cases)("refuses $name", async ({ setup }) => {
    expect(await attached(projectChat, LEGIT)).toBe(LEGIT_BYTES);
    const { filePath, marker } = setup();
    const before = mail.sent.length;
    await expect(send(projectChat, { filePath })).rejects.toThrow();
    expect(mail.sent).toHaveLength(before);
    noEmailCarries(marker);
  });

  it("refuses a hard link in the agent's own workspace to the live config", async () => {
    // The agent's workspace was a root before #92: root containment let this
    // link through, and the email carried the config.
    const link = path.join(workspaceOf(OPEN), "config.json");
    fs.linkSync(path.join(stateDir, "1p.json"), link);
    await expect(send(projectChat, { filePath: link })).rejects.toThrow(/hardlink/i);
    expect(mail.sent).toHaveLength(0);
  });

  it("refuses a file over the email size cap", async () => {
    expect(await attached(projectChat, LEGIT)).toBe(LEGIT_BYTES);
    const big = path.join(project, "drafts", "big.bin");
    fs.closeSync(fs.openSync(big, "w"));
    fs.truncateSync(big, EMAIL_CAP + 1);
    await expect(send(projectChat, { filePath: big })).rejects.toThrow(/exceeds/);
    expect(mail.sent).toHaveLength(1);
  });
});

describe("a jailed agent's project chat", () => {
  it("cannot attach the project's file, which an open agent's chat in the same project can", async () => {
    expect(await attached(projectChat, LEGIT)).toBe(LEGIT_BYTES);
    await expect(send(jailedProjectChat, { filePath: path.join(project, LEGIT) })).rejects.toThrow();
    expect(mail.sent).toHaveLength(1);
  });
});

describe("a send with buffer", () => {
  it("is refused, naming filePath, and sends nothing", async () => {
    await expect(
      send(projectChat, {
        buffer: Buffer.from(LEGIT_BYTES).toString("base64"),
        filename: "draft.txt",
        contentType: "text/plain",
      }),
    ).rejects.toThrow(/filePath/);
    expect(mail.sent).toHaveLength(0);
  });
});
