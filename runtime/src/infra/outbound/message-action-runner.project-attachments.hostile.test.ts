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
 *
 * #93: several files. An email with three attachments went out as three emails,
 * the body on the first and the others empty, because delivery called the
 * adapter once per file; and the tool took one file. `filePaths` takes several,
 * each meeting every refusal above, and an adapter that carries several files in
 * one message (`sendMediaList`) is handed them all at once. A chat channel still
 * sends one message per file.
 *
 * The security review of #92: a sandboxed run reads only its sandbox, through
 * every media key a channel reads; a delivery whose caller gave no roots reads
 * with the agent's alone, never the conversation's project; and a plugin action
 * is handed the requesting session's roots like a send.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emailOutbound } from "../../../extensions/email/src/outbound-adapter.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../../agents/policy/local-resource-principal.js";
import { jsonResult, readStringParam } from "../../agents/tools/common.js";
import { resolvePlayerOneConfigHome } from "../../canon/paths.js";
import type {
  ChannelOutboundContext,
  ChannelOutboundMediaListContext,
  ChannelPlugin,
} from "../../channels/plugins/types.js";
import { sessionIndexSetProjectIds } from "../../chat-catalog/session-index.js";
import {
  closeChatCatalogDbForTests,
  getChatCatalogDb,
  setChatCatalogDbPathForTests,
} from "../../chat-catalog/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { loadWebMedia } from "../../media/web-media.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { createProject, setProjectDefaultWorkspace, setProjectLink } from "../../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { createChannelTestPluginBase, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { deliverOutboundPayloads } from "./deliver.js";
import { runMessageAction } from "./message-action-runner.js";

type SentEmail = { body?: string; attachments?: Array<{ filename: string; content: Buffer }> };
const mail = vi.hoisted(() => ({
  sent: [] as SentEmail[],
  roots: [] as Array<readonly string[] | undefined>,
  chat: [] as Array<{ text: string; mediaUrl?: string }>,
  actions: [] as Array<{ action: string; roots?: readonly string[]; bytes?: string; source?: string }>,
}));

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
    sendMediaList: async (ctx: ChannelOutboundMediaListContext) => {
      mail.roots.push(ctx.mediaLocalRoots);
      return await emailOutbound.sendMediaList!(ctx);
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

/**
 * A channel whose own message actions read the file, as Telegram's and
 * Matrix's do: `mediaUrl` first, then `media`, then Matrix's profile avatar
 * (`avatarPath`, or a local `avatarUrl`), with the roots it was handed. An
 * `mxc://` avatar is Matrix's own address and is set as it is, never read.
 */
const actionsPlugin: ChannelPlugin = {
  ...createChannelTestPluginBase({
    id: "matrix",
    config: { listAccountIds: () => ["default"], resolveAccount: () => ({ enabled: true }), isConfigured: () => true },
  }),
  actions: {
    describeMessageTool: () => null,
    handleAction: async (ctx) => {
      const entry: (typeof mail.actions)[number] = { action: ctx.action, roots: ctx.mediaLocalRoots };
      mail.actions.push(entry);
      const source =
        readStringParam(ctx.params, "mediaUrl") ??
        readStringParam(ctx.params, "media") ??
        readStringParam(ctx.params, "avatarPath") ??
        readStringParam(ctx.params, "avatarUrl");
      entry.source = source;
      if (source && !source.startsWith("mxc://")) {
        const media = await loadWebMedia(source, { maxBytes: 1024 * 1024, localRoots: ctx.mediaLocalRoots });
        entry.bytes = media.buffer.toString("utf8");
      }
      return jsonResult({ ok: true });
    },
  },
  messaging: {
    normalizeTarget: (raw) => raw.trim() || undefined,
    targetResolver: {
      looksLikeId: () => true,
      hint: "<room id>",
      resolveTarget: async ({ input }) => ({ to: input.trim(), kind: "user" as const, source: "directory" as const }),
    },
  },
};

/** A chat channel: text and one file per message, nothing that carries several. */
const chatPlugin: ChannelPlugin = {
  ...createChannelTestPluginBase({
    id: "telegram",
    config: { listAccountIds: () => ["default"], resolveAccount: () => ({ enabled: true }), isConfigured: () => true },
  }),
  outbound: {
    deliveryMode: "direct",
    sendText: async (ctx) => {
      mail.chat.push({ text: ctx.text });
      return { channel: "telegram", messageId: `t${mail.chat.length}` };
    },
    sendMedia: async (ctx) => {
      mail.chat.push({ text: ctx.text, mediaUrl: ctx.mediaUrl });
      return { channel: "telegram", messageId: `t${mail.chat.length}` };
    },
  },
  messaging: {
    normalizeTarget: (raw) => raw.trim() || undefined,
    targetResolver: {
      looksLikeId: () => true,
      hint: "<chat id>",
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
let otherProjectId: string;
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
  mail.chat.length = 0;
  mail.actions.length = 0;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "send-project-attachment-")));
  stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", path.join(stateDir, "1p.json"));
  vi.stubEnv("PLAYER_ONE_HOME", path.join(root, "home"));
  cfg = {
    channels: { email: {}, telegram: {}, matrix: {} },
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
  otherProjectId = projectWith("ws-other", "Elsewhere");
  projectChat = chatIn(OPEN, projectId, "lighthouse");
  jailedProjectChat = chatIn(JAILED, projectId, "visitor");
  write(path.join(project, LEGIT), LEGIT_BYTES);

  setActivePluginRegistry(
    createTestRegistry([
      { pluginId: "email", source: "test", plugin: emailPlugin },
      { pluginId: "telegram", source: "test", plugin: chatPlugin },
      { pluginId: "matrix", source: "test", plugin: actionsPlugin },
    ]),
  );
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

/** Every way a path can reach what a project chat may not read (#92). */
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

describe("several files in one send (#93)", () => {
  /** A file in the project's drafts, named by its workspace-relative path. */
  const draft = (name: string, content: string) => {
    write(path.join(project, "drafts", name), content);
    return `drafts/${name}`;
  };
  const three = () => ["a.txt", "b.txt", "c.txt"].map((name) => draft(name, `bytes of ${name}`));
  const attachmentBytes = (email: SentEmail | undefined) =>
    (email?.attachments ?? []).map((attachment) => attachment.content.toString("utf8"));

  it("are one email with every file attached and the body once", async () => {
    await send(projectChat, { message: "Here are the three.", filePaths: three() });
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].body).toBe("Here are the three.");
    expect(attachmentBytes(mail.sent[0])).toEqual(["bytes of a.txt", "bytes of b.txt", "bytes of c.txt"]);
  });

  it("are one email when the body names them in MEDIA lines", async () => {
    const lines = three().map((file) => `MEDIA:${path.join(project, file)}`);
    await send(projectChat, { message: ["Here are the three.", ...lines].join("\n") });
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].body?.trim()).toBe("Here are the three.");
    expect(attachmentBytes(mail.sent[0])).toEqual(["bytes of a.txt", "bytes of b.txt", "bytes of c.txt"]);
  });

  it("are refused together, with nothing sent, when they come to more than one email carries", async () => {
    const big = ["big-1.bin", "big-2.bin"].map((name) => {
      const file = path.join(project, "drafts", name);
      fs.closeSync(fs.openSync(file, "w"));
      fs.truncateSync(file, EMAIL_CAP / 2 + 1);
      return file;
    });
    await expect(send(projectChat, { filePaths: [LEGIT, ...big] })).rejects.toThrow(/25 MB/);
    expect(mail.sent).toHaveLength(0);
  });

  it("go to a chat channel as one message per file, the text on the first", async () => {
    await runMessageAction({
      cfg,
      action: "send",
      params: { channel: "telegram", target: "12345", message: "Here are the three.", filePaths: three() } as never,
      sessionKey: projectChat,
    });
    expect(mail.chat.map((message) => [message.text, path.basename(message.mediaUrl ?? "")])).toEqual([
      ["Here are the three.", "a.txt"],
      ["", "b.txt"],
      ["", "c.txt"],
    ]);
  });

  it("are ten at most: an eleventh refuses the send, and ten go", async () => {
    const files = Array.from({ length: 11 }, (_, index) => draft(`f${index}.txt`, `file ${index}`));
    await expect(send(projectChat, { filePaths: files })).rejects.toThrow(/at most 10/);
    expect(mail.sent).toHaveLength(0);
    await send(projectChat, { filePaths: files.slice(0, 10) });
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].attachments).toHaveLength(10);
  });

  it.each(cases)("refuse $name among them, with nothing sent", async ({ setup }) => {
    const second = draft("second.txt", "the second draft");
    await send(projectChat, { filePaths: [LEGIT, second] });
    expect(attachmentBytes(mail.sent[0])).toEqual([LEGIT_BYTES, "the second draft"]);
    const { filePath, marker } = setup();
    await expect(send(projectChat, { filePaths: [LEGIT, filePath] })).rejects.toThrow();
    expect(mail.sent).toHaveLength(1);
    noEmailCarries(marker);
  });
});

describe("a plugin action (#92 review)", () => {
  it("is handed the requesting session's roots, so a project chat's file reaches it", async () => {
    await runMessageAction({
      cfg,
      action: "thread-reply",
      params: {
        channel: "matrix",
        target: "!room",
        message: "In the thread.",
        media: path.join(project, LEGIT),
      } as never,
      sessionKey: projectChat,
    });
    expect(mail.actions).toHaveLength(1);
    expect(mail.actions[0].roots).toContain(project);
    expect(mail.actions[0].bytes).toBe(LEGIT_BYTES);
  });
});

describe("a delivery its caller gave no roots (#92 review)", () => {
  /** As the gateway's send RPC calls it: the session is the target conversation, not whoever asked. */
  const deliverAs = async (sessionKey: string, mediaUrl: string) =>
    await deliverOutboundPayloads({
      cfg,
      channel: "email",
      to: "bob@example.com",
      payloads: [{ text: "For you.", mediaUrl }],
      session: { key: sessionKey, agentId: OPEN },
      skipQueue: true,
    });

  it("reads with the agent's roots alone, never the conversation's project", async () => {
    const own = path.join(workspaceOf(OPEN), "notes.txt");
    write(own, "the agent's own notes");
    const conversation = chatIn(OPEN, otherProjectId, "bob-at-example");
    await deliverAs(conversation, own);
    expect(mail.sent.at(-1)?.attachments?.map((attachment) => attachment.content.toString("utf8"))).toEqual([
      "the agent's own notes",
    ]);

    const theirs = path.join(otherProject, "contract.txt");
    write(theirs, "the other project's contract");
    await expect(deliverAs(conversation, theirs)).rejects.toThrow(/not under an allowed directory/);
    expect(mail.sent).toHaveLength(1);
    noEmailCarries("the other project's contract");
  });
});

describe("a sandboxed project chat (#92 review)", () => {
  let sandboxRoot: string;
  const realFile = () => path.join(project, "private", "plan.txt");

  beforeEach(() => {
    sandboxRoot = path.join(stateDir, "sandboxes", "agent-main-abc");
    write(path.join(sandboxRoot, "ok.txt"), "the sandbox's copy");
    write(realFile(), "the real project file");
  });

  /** A profile update takes no target or message; every other action here does. */
  const act = async (action: string, params: Record<string, unknown>) =>
    await runMessageAction({
      cfg,
      action: action as never,
      params: {
        channel: "matrix",
        ...(action === "set-profile" ? {} : { target: "!room", message: "hi" }),
        ...params,
      } as never,
      sessionKey: projectChat,
      sandboxRoot,
    });

  const noChannelReadTheRealFile = () => {
    expect(mail.actions.filter((entry) => entry.bytes === "the real project file")).toHaveLength(0);
  };

  it("hands a channel its own sandbox, never another's or the session's workspaces", async () => {
    await act("send", { mediaUrl: "ok.txt" });
    expect(mail.actions[0].bytes).toBe("the sandbox's copy");
    expect(mail.actions[0].roots).toContain(sandboxRoot);
    expect(mail.actions[0].roots).not.toContain(project);
    expect(mail.actions[0].roots).not.toContain(workspaceOf(OPEN));
    // Not the folder every agent's sandbox lives in (#92 review, second round).
    expect(mail.actions[0].roots).not.toContain(path.join(stateDir, "sandboxes"));
  });

  it.each(["mediaUrl", "media", "avatarPath"])(
    "refuses a URL-shaped path in %s that climbs out to another agent's sandbox",
    async (key) => {
      const theirs = path.join(stateDir, "sandboxes", "agent-coder-zzz", "customer-notes.txt");
      write(theirs, "another sandbox's file");
      const climb = `x://${"../".repeat(40)}${theirs.replace(/^\//, "")}`;
      await expect(act(key === "avatarPath" ? "set-profile" : "send", { [key]: climb })).rejects.toThrow();
      expect(mail.actions.filter((entry) => entry.bytes === "another sandbox's file")).toHaveLength(0);
    },
  );

  it("hands an mxc:// avatar on as it is", async () => {
    await act("set-profile", { avatarUrl: "mxc://example.org/avatar" });
    expect(mail.actions[0].source).toBe("mxc://example.org/avatar");
  });

  it("reads a relative avatarPath from the sandbox", async () => {
    await act("set-profile", { avatarPath: "ok.txt" });
    expect(mail.actions[0].bytes).toBe("the sandbox's copy");
  });

  it.each([
    ["send", "mediaUrl"],
    ["send", "media"],
    ["send", "filePath"],
    ["thread-reply", "mediaUrl"],
    ["set-profile", "avatarUrl"],
    ["set-profile", "avatarPath"],
  ])("refuses the real project file named by %s's %s", async (action, key) => {
    await expect(act(action, { [key]: realFile() })).rejects.toThrow();
    noChannelReadTheRealFile();
  });

  it.each(["filePaths", "mediaUrls"])("refuses the real project file listed in %s", async (key) => {
    await expect(act("send", { [key]: ["ok.txt", realFile()] })).rejects.toThrow();
    noChannelReadTheRealFile();
  });
});

describe("a project chat's profile avatar (#92 review, second round)", () => {
  it("reads a relative avatarPath from the project's workspace", async () => {
    await runMessageAction({
      cfg,
      action: "set-profile",
      params: { channel: "matrix", avatarPath: LEGIT } as never,
      sessionKey: projectChat,
    });
    expect(mail.actions[0].source).toBe(path.join(project, LEGIT));
    expect(mail.actions[0].bytes).toBe(LEGIT_BYTES);
  });
});

describe("a link in the project that leads outside (#92 review, second round)", () => {
  /** What the agent is told, with the path it named taken out. */
  const refusal = async (filePath: string) =>
    await send(projectChat, { filePath }).then(
      () => "sent",
      (error: Error) => error.message.replaceAll(filePath, "<path>"),
    );

  it("is refused in the same words whether what it leads to exists or not", async () => {
    write(path.join(otherProject, "exists.txt"), "the other project's file");
    const drafts = path.join(project, "drafts");
    fs.symlinkSync(path.join(otherProject, "exists.txt"), path.join(drafts, "to-existing.txt"));
    fs.symlinkSync(path.join(otherProject, "missing.txt"), path.join(drafts, "to-missing.txt"));
    fs.symlinkSync(otherProject, path.join(drafts, "dir-existing"));
    fs.symlinkSync(path.join(otherProject, "no-such-dir"), path.join(drafts, "dir-missing"));

    const outside = await refusal(path.join(drafts, "to-existing.txt"));
    expect(outside).toBe("Local media path is not under an allowed directory: <path>");
    expect(await refusal(path.join(drafts, "to-missing.txt"))).toBe(outside);
    expect(await refusal(path.join(drafts, "dir-existing", "anything.txt"))).toBe(outside);
    expect(await refusal(path.join(drafts, "dir-missing", "anything.txt"))).toBe(outside);
    expect(mail.sent).toHaveLength(0);
  });
});
