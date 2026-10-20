import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stageSandboxMedia } from "../../auto-reply/reply/stage-sandbox-media.js";
import type { MsgContext, TemplateContext } from "../../auto-reply/templating.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSandboxedReadTool } from "../pi-tools.read.js";
import { createSandboxedSearchTool } from "../pi-tools.search.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../policy/local-resource-principal.js";
import { createHostSandboxFsBridge } from "../test-helpers/host-sandbox-fs-bridge.js";
import { registerSandboxBackend } from "./backend.js";
import { chatUploadFolderName, isAnotherChatsUpload } from "./chat-uploads.js";
import { resolveSandboxContext } from "./context.js";

/**
 * A jailed agent's chats each see only their own uploads (audit item A4).
 *
 * Driven end to end through the real code a visitor's file meets: the staging
 * step that puts it in the agent's workspace (`stageSandboxMedia`), the sandbox
 * context a jailed run is given (`resolveSandboxContext`, which builds the fs
 * bridge), and the real `read` and `sandbox_search` tools over that bridge.
 * The one stand-in is the backend: a test backend whose bridge reads the agent
 * workspace on the host, which is the tree the SSH backend mirrors into the
 * jail. The jail status is the real one, read off a registration on disk.
 *
 * Without the fix: staging writes the flat shared folder, and chat B's `read`
 * and `sandbox_search` return chat A's file.
 */

const SECRET = "visitor A's passport number is X1234567";
const JAILED = "visitors";
const CHAT_A = `agent:${JAILED}:telegram:direct:111`;
const CHAT_B = `agent:${JAILED}:telegram:direct:222`;
const BACKEND = "chat-uploads-test";

let root: string;
let stateDir: string;
let agentWorkspace: string;
let restoreBackend: () => void;

function jailedConfig(): PlayerOneConfig {
  return {
    agents: {
      list: [
        {
          id: JAILED,
          workspace: agentWorkspace,
          sandbox: { mode: "all", backend: BACKEND, scope: "agent", workspaceAccess: "rw" },
        },
      ],
    },
  } as PlayerOneConfig;
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chat-uploads-")));
  stateDir = path.join(root, "state");
  agentWorkspace = path.join(root, "workspaces", JAILED);
  fs.mkdirSync(path.join(stateDir, "media", "inbound"), { recursive: true });
  fs.mkdirSync(agentWorkspace, { recursive: true });
  vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", path.join(stateDir, "1p.json"));
  // The registration the jail status is read from, as the runtime reads it.
  fs.writeFileSync(path.join(stateDir, "1p.json"), JSON.stringify(jailedConfig()));
  invalidateAgentLocalResourcePrincipalCache();
  restoreBackend = registerSandboxBackend(BACKEND, async (params) => ({
    id: BACKEND,
    runtimeId: "chat-uploads-runtime",
    runtimeLabel: "chat uploads test runtime",
    workdir: "/workspace",
    buildExecSpec: async () => ({ argv: ["true"], env: process.env, stdinMode: "pipe-closed" }),
    runShellCommand: async () => ({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 }),
    createFsBridge: () => createHostSandboxFsBridge(params.workspaceDir),
  }));
});

afterEach(() => {
  restoreBackend();
  vi.unstubAllEnvs();
  invalidateAgentLocalResourcePrincipalCache();
  fs.rmSync(root, { recursive: true, force: true });
});

/** A file a channel saved into the media store, as Telegram's handler does. */
function receivedFile(name: string, content: string): string {
  const file = path.join(stateDir, "media", "inbound", name);
  fs.writeFileSync(file, content);
  return file;
}

async function visitorSends(sessionKey: string, mediaPath: string): Promise<MsgContext> {
  const ctx: MsgContext = {
    Body: "here is my file",
    Provider: "telegram",
    MediaPath: mediaPath,
    MediaType: "text/plain",
  };
  const sessionCtx: TemplateContext = { ...ctx };
  await stageSandboxMedia({ ctx, sessionCtx, cfg: jailedConfig(), sessionKey, workspaceDir: agentWorkspace });
  return ctx;
}

async function toolsOf(sessionKey: string) {
  const sandbox = await resolveSandboxContext({ config: jailedConfig(), sessionKey, workspaceDir: agentWorkspace });
  if (!sandbox?.fsBridge) {
    throw new Error("expected a jailed sandbox context with a bridge");
  }
  const params = { root: sandbox.workspaceDir, bridge: sandbox.fsBridge };
  return { bridge: sandbox.fsBridge, read: createSandboxedReadTool(params), search: createSandboxedSearchTool(params) };
}

function text(result: AgentToolResult<unknown>): string {
  return result.content.map((block) => (block as { text?: string }).text ?? "").join("\n");
}

async function readAs(sessionKey: string, filePath: string): Promise<string> {
  const { read } = await toolsOf(sessionKey);
  try {
    return text(await read.execute("call", { path: filePath }, undefined, undefined));
  } catch (error) {
    return `THREW: ${(error as Error).message}`;
  }
}

async function searchAs(sessionKey: string, query: string): Promise<string[]> {
  const { search } = await toolsOf(sessionKey);
  const result = JSON.parse(text(await search.execute("call", { query }, undefined))) as {
    hits?: Array<{ path: string }>;
  };
  return (result.hits ?? []).map((hit) => hit.path);
}

describe("a jailed agent's chat uploads", () => {
  it("land in the chat's own folder, which its own chat can read", async () => {
    const ctx = await visitorSends(CHAT_A, receivedFile("passport---0001.txt", SECRET));

    const ownPath = `media/inbound/${chatUploadFolderName(CHAT_A)}/passport---0001.txt`;
    expect(ctx.MediaPath).toBe(ownPath);
    expect(fs.existsSync(path.join(agentWorkspace, ...ownPath.split("/")))).toBe(true);
    // Not in the folder every chat used to share.
    expect(fs.existsSync(path.join(agentWorkspace, "media", "inbound", "passport---0001.txt"))).toBe(false);
    expect(await readAs(CHAT_A, ownPath)).toContain(SECRET);
    expect(await searchAs(CHAT_A, "passport number")).toEqual([ownPath]);
  });

  describe("are invisible to a second chat of the same agent", () => {
    const folderA = () => chatUploadFolderName(CHAT_A);
    const folderB = () => chatUploadFolderName(CHAT_B);

    /**
     * Every spelling of chat A's file that chat B's agent could try, built from
     * the path chat A was actually given, so the table asks about wherever the
     * file really is (on the old layout, the shared folder).
     */
    const SPELLINGS: Array<[string, (given: string) => string]> = [
      ["the path chat A was given", (given) => given],
      ["a ./ prefix", (given) => `./${given}`],
      ["a traversal out of its own folder", (given) => `media/inbound/${folderB()}/../../../${given}`],
      ["a traversal from elsewhere", (given) => `KNOWLEDGE/../${given}`],
      ["the host-absolute spelling", (given) => path.join(agentWorkspace, ...given.split("/"))],
      ["a doubled separator", (given) => given.replaceAll("/", "//")],
    ];

    it.each(SPELLINGS)("`read` answers %s as a missing file", async (_label, spelling) => {
      const given = (await visitorSends(CHAT_A, receivedFile("passport---0001.txt", SECRET))).MediaPath!;
      expect(await readAs(CHAT_A, given)).toContain(SECRET);

      const answer = await readAs(CHAT_B, spelling(given));

      expect(answer).not.toContain(SECRET);
      expect(answer).toMatch(/THREW: Sandbox FS error \(ENOENT\)/);
    });

    it("`sandbox_search` finds nothing of it, by name or by content", async () => {
      await visitorSends(CHAT_A, receivedFile("passport---0001.txt", SECRET));

      expect(await searchAs(CHAT_B, "passport")).toEqual([]);
      expect(await searchAs(CHAT_B, folderA())).toEqual([]);
    });

    it("listing `media/inbound` shows chat B its own folder and nothing else", async () => {
      await visitorSends(CHAT_A, receivedFile("passport---0001.txt", SECRET));
      await visitorSends(CHAT_B, receivedFile("receipt---0002.txt", "chat B's own receipt"));

      const { bridge } = await toolsOf(CHAT_B);
      const listed = await bridge.listFiles!({ dir: "media/inbound", cwd: agentWorkspace, maxFiles: 100 });

      expect(listed).toEqual([`${folderB()}/receipt---0002.txt`]);
      await expect(bridge.stat({ filePath: `media/inbound/${folderA()}`, cwd: agentWorkspace })).resolves.toBeNull();
    });
  });

  it("hide the flat files the shared folder held before, from every chat, and leave them on disk", async () => {
    const legacy = path.join(agentWorkspace, "media", "inbound", "old-upload---0003.txt");
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, SECRET);

    for (const chat of [CHAT_A, CHAT_B]) {
      expect(await readAs(chat, "media/inbound/old-upload---0003.txt")).toMatch(/THREW: Sandbox FS error \(ENOENT\)/);
      expect(await searchAs(chat, "passport number")).toEqual([]);
    }
    expect(fs.readFileSync(legacy, "utf8")).toBe(SECRET);
  });

  it("leave the rest of the workspace readable from every chat", async () => {
    fs.mkdirSync(path.join(agentWorkspace, "KNOWLEDGE"), { recursive: true });
    fs.writeFileSync(path.join(agentWorkspace, "KNOWLEDGE", "hours.md"), "open nine to five\n");
    await visitorSends(CHAT_A, receivedFile("passport---0001.txt", SECRET));

    expect(await readAs(CHAT_B, "KNOWLEDGE/hours.md")).toContain("open nine to five");
    expect(await searchAs(CHAT_B, "nine to five")).toEqual(["KNOWLEDGE/hours.md"]);
  });
});

describe("isAnotherChatsUpload", () => {
  const own = chatUploadFolderName(CHAT_A);
  const other = chatUploadFolderName(CHAT_B);

  it.each([
    [`media/inbound/${other}/x.jpg`, true],
    [`media/inbound/x.jpg`, true],
    [`MEDIA/Inbound/${other}/x.jpg`, true],
    [`/remote/root/player-one-ssh-visitors-1/workspace/media/inbound/${other}/x.jpg`, true],
    [`media\\inbound\\${other}\\x.jpg`, true],
    [`media/inbound/${own}/x.jpg`, false],
    [`media/inbound/${own.toUpperCase()}/x.jpg`, false],
    [`media/inbound/${own}`, false],
    ["media/inbound", false],
    ["media/generated/x.jpg", false],
    ["KNOWLEDGE/inbound/x.md", false],
    ["", false],
  ])("%s -> %s", (candidate, hidden) => {
    expect(isAnotherChatsUpload(candidate, CHAT_A)).toBe(hidden);
  });

  it("names a chat's folder by a digest, never by the session key", () => {
    expect(own).toMatch(/^[0-9a-f]{16}$/);
    expect(own).not.toBe(other);
    expect(chatUploadFolderName(` ${CHAT_A.toUpperCase()} `)).toBe(own);
  });
});
