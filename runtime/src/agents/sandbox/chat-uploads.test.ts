import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadA2aInstanceIdentity, resolveA2aIdentityPath, rotateA2aInstanceIdentity } from "../../a2a/identity.js";
import { stageSandboxMedia } from "../../auto-reply/reply/stage-sandbox-media.js";
import type { MsgContext, TemplateContext } from "../../auto-reply/templating.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSandboxedReadTool } from "../pi-tools.read.js";
import { createSandboxedSearchTool } from "../pi-tools.search.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../policy/local-resource-principal.js";
import { registerSandboxBackend } from "./backend.js";
import { chatUploadFolderName, isAnotherChatsUpload } from "./chat-uploads.js";
import { resolveSandboxContext } from "./context.js";
import type { SandboxFsBridge } from "./fs-bridge.js";
import { localShellJail } from "./local-shell-jail.test-helpers.js";
import { createRemoteShellSandboxFsBridge } from "./remote-fs-bridge.js";

/**
 * A jailed agent's chats each see only their own uploads (audit item A4).
 *
 * Driven end to end through the real code a visitor's file meets: the staging
 * step that puts it in the agent's workspace (`stageSandboxMedia`), the sandbox
 * context a jailed run is given (`resolveSandboxContext`, which builds the fs
 * bridge), and the real `read` and `sandbox_search` tools over that bridge.
 * The one stand-in is the transport: the bridge is the real remote bridge a
 * jailed agent's SSH backend builds (`remote-fs-bridge.ts`), with its shell
 * scripts run in a local shell instead of over SSH, against the agent
 * workspace, which is the tree the SSH backend mirrors into the jail. The jail
 * status is the real one, read off a registration on disk.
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
  // The instance identity a running gateway has from its first boot: the key
  // chat folders are named under.
  expect(loadA2aInstanceIdentity().ok).toBe(true);
  restoreBackend = registerSandboxBackend(BACKEND, async (params) => ({
    id: BACKEND,
    runtimeId: "chat-uploads-runtime",
    runtimeLabel: "chat uploads test runtime",
    workdir: "/workspace",
    buildExecSpec: async () => ({ argv: ["true"], env: process.env, stdinMode: "pipe-closed" }),
    runShellCommand: async () => ({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 }),
    createFsBridge: ({ sandbox }) =>
      observeCanonicalPath(createRemoteShellSandboxFsBridge({ sandbox, runtime: localShellJail(params.workspaceDir) })),
  }));
});

/** Called once each time the bridge has said where a path leads: the moment a race would strike. */
let afterCanonicalPath: (() => void) | undefined;

/** The bridge, with `afterCanonicalPath` run right after every `canonicalPath` answer. */
function observeCanonicalPath(bridge: SandboxFsBridge): SandboxFsBridge {
  return new Proxy(bridge, {
    get(target, property, receiver) {
      if (property === "canonicalPath") {
        return async (params: Parameters<NonNullable<SandboxFsBridge["canonicalPath"]>>[0]) => {
          const answer = await target.canonicalPath!(params);
          afterCanonicalPath?.();
          return answer;
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

afterEach(() => {
  afterCanonicalPath = undefined;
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
      expect(await searchAs(CHAT_B, folderA()!)).toEqual([]);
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

describe("the operator's web uploads in a jailed agent's workspace", () => {
  const PLAN = "the operator's draft price list, not for customers";

  function operatorAttaches(relative: string): string {
    const file = path.join(agentWorkspace, ...relative.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, PLAN);
    return file;
  }

  it.each([
    ["the path the web chat chose", "attachments/2026/oct/20/price-list.txt"],
    ["a ./ prefix", "./attachments/2026/oct/20/price-list.txt"],
    ["a traversal", "KNOWLEDGE/../attachments/2026/oct/20/price-list.txt"],
    ["a large voice note's transcript", "attachments/transcripts/delivery-1.md"],
  ])("are not readable from a visitor's chat: %s", async (_label, spelling) => {
    operatorAttaches("attachments/2026/oct/20/price-list.txt");
    operatorAttaches("attachments/transcripts/delivery-1.md");
    await visitorSends(CHAT_B, receivedFile("receipt---0002.txt", "chat B's own receipt"));

    const answer = await readAs(CHAT_B, spelling);

    expect(answer).not.toContain(PLAN);
    expect(answer).toMatch(/THREW: Sandbox FS error \(ENOENT\)/);
  });

  it("are neither listed nor found by search, by name or content, and stay on disk", async () => {
    const file = operatorAttaches("attachments/2026/oct/20/price-list.txt");
    const { bridge } = await toolsOf(CHAT_B);

    expect(await bridge.listFiles!({ dir: "attachments", cwd: agentWorkspace, maxFiles: 100 })).toEqual([]);
    expect(await searchAs(CHAT_B, "price")).toEqual([]);
    expect(fs.readFileSync(file, "utf8")).toBe(PLAN);
  });

  it("do not consume the listing file cap ahead of the chat's own files and knowledge", async () => {
    const folderA = chatUploadFolderName(CHAT_A)!;
    const folderB = chatUploadFolderName(CHAT_B)!;
    for (let i = 0; i < 20; i += 1) {
      operatorAttaches(`attachments/2026/oct/20/item-${String(i).padStart(2, "0")}.txt`);
    }
    const otherInbound = path.join(agentWorkspace, "media", "inbound", folderA);
    fs.mkdirSync(otherInbound, { recursive: true });
    for (let i = 0; i < 20; i += 1) {
      fs.writeFileSync(path.join(otherInbound, `other-${String(i).padStart(2, "0")}.txt`), "other");
    }
    const otherInbox = path.join(agentWorkspace, "inbox", folderA, "set-1");
    fs.mkdirSync(otherInbox, { recursive: true });
    for (let i = 0; i < 20; i += 1) {
      fs.writeFileSync(path.join(otherInbox, `inbox-${String(i).padStart(2, "0")}.txt`), "other");
    }
    fs.mkdirSync(path.join(agentWorkspace, "KNOWLEDGE"), { recursive: true });
    fs.writeFileSync(path.join(agentWorkspace, "KNOWLEDGE", "hours.md"), "open nine to five\n");
    await visitorSends(CHAT_B, receivedFile("receipt---0002.txt", "chat B's own receipt"));
    const ownInbox = path.join(agentWorkspace, "inbox", folderB, "set-2");
    fs.mkdirSync(ownInbox, { recursive: true });
    fs.writeFileSync(path.join(ownInbox, "notes.txt"), "chat B's own notes");

    const { bridge } = await toolsOf(CHAT_B);
    const listed = (await bridge.listFiles!({ dir: ".", cwd: agentWorkspace, maxFiles: 10 })).toSorted();

    expect(listed).toEqual(
      [
        "KNOWLEDGE/hours.md",
        `inbox/${folderB}/set-2/notes.txt`,
        `media/inbound/${folderB}/receipt---0002.txt`,
      ].toSorted(),
    );
  });

  it("leave a knowledge folder that happens to be called attachments readable", async () => {
    operatorAttaches("KNOWLEDGE/attachments/brochure.txt");

    expect(await readAs(CHAT_B, "KNOWLEDGE/attachments/brochure.txt")).toContain(PLAN);
  });
});

describe("file sets a paired instance sent a jailed agent", () => {
  const LEDGER = "the other customer's ledger";

  function landed(relative: string, content: string): void {
    const file = path.join(agentWorkspace, ...relative.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  it("are readable in their own chat and in no other, the sets from before included", async () => {
    const setInA = `inbox/${chatUploadFolderName(CHAT_A)}/1a2b3c4d/ledger.txt`;
    const setInB = `inbox/${chatUploadFolderName(CHAT_B)}/5e6f7a8b/notes.txt`;
    landed(setInA, LEDGER);
    landed(setInB, "chat B's own notes");
    landed("inbox/9c0d1e2f/old-ledger.txt", LEDGER);

    expect(await readAs(CHAT_A, setInA)).toContain(LEDGER);
    expect(await readAs(CHAT_B, setInB)).toContain("chat B's own notes");
    for (const spelling of [setInA, `./${setInA}`, "inbox/9c0d1e2f/old-ledger.txt"]) {
      expect(await readAs(CHAT_B, spelling)).toMatch(/THREW: Sandbox FS error \(ENOENT\)/);
    }
    expect(await searchAs(CHAT_B, "ledger")).toEqual([]);
    const { bridge } = await toolsOf(CHAT_B);
    expect(await bridge.listFiles!({ dir: "inbox", cwd: agentWorkspace, maxFiles: 100 })).toEqual([
      `${chatUploadFolderName(CHAT_B)}/5e6f7a8b/notes.txt`,
    ]);
  });
});

describe("a link swapped in after the guard has judged the path", () => {
  it("fails the read instead of carrying it into another chat's folder", async () => {
    const given = (await visitorSends(CHAT_A, receivedFile("notes---0001.txt", SECRET))).MediaPath!;
    const knowledge = path.join(agentWorkspace, "KNOWLEDGE");
    fs.mkdirSync(knowledge, { recursive: true });
    fs.writeFileSync(path.join(knowledge, "notes---0001.txt"), "the public opening hours");
    const { bridge } = await toolsOf(CHAT_B);
    // Code in the jail swaps KNOWLEDGE for a link into chat A's folder the
    // moment after the guard learns where the path leads, and before the read.
    let swapped = false;
    afterCanonicalPath = () => {
      if (!swapped) {
        swapped = true;
        fs.renameSync(knowledge, `${knowledge}.before`);
        fs.symlinkSync(path.dirname(path.join(agentWorkspace, ...given.split("/"))), knowledge);
      }
    };

    const read = bridge.readFile({ filePath: "KNOWLEDGE/notes---0001.txt", cwd: agentWorkspace }).then(
      (bytes) => bytes.toString("utf8"),
      (error: Error) => `THREW: ${error.message}`,
    );

    const answer = await read;
    expect(swapped).toBe(true);
    expect(answer).not.toContain(SECRET);
    expect(answer).toMatch(/^THREW:/);
  });
});

describe("a symlink in a jailed agent's workspace", () => {
  /**
   * Links planted where a converter running as the jail's user could plant
   * them: inside chat B's own folder and elsewhere in the workspace, each
   * leading into chat A's folder. Judged where they lead, they lead nowhere.
   */
  async function plantLinks(): Promise<{ given: string; folderB: string }> {
    const given = (await visitorSends(CHAT_A, receivedFile("passport---0001.txt", SECRET))).MediaPath!;
    await visitorSends(CHAT_B, receivedFile("receipt---0002.txt", "chat B's own receipt"));
    const folderB = chatUploadFolderName(CHAT_B)!;
    const target = path.join(agentWorkspace, ...given.split("/"));
    const inB = path.join(agentWorkspace, "media", "inbound", folderB);
    fs.symlinkSync(path.relative(inB, target), path.join(inB, "link.txt"));
    fs.mkdirSync(path.join(agentWorkspace, "KNOWLEDGE"), { recursive: true });
    fs.symlinkSync(target, path.join(agentWorkspace, "KNOWLEDGE", "notes.txt"));
    fs.symlinkSync(path.dirname(target), path.join(agentWorkspace, "KNOWLEDGE", "peek"));
    fs.writeFileSync(path.join(agentWorkspace, "KNOWLEDGE", "hours.md"), "open nine to five\n");
    fs.symlinkSync("hours.md", path.join(agentWorkspace, "KNOWLEDGE", "opening-times.md"));
    return { given, folderB };
  }

  it.each([
    ["a link in the chat's own folder", (folderB: string) => `media/inbound/${folderB}/link.txt`],
    ["a link elsewhere in the workspace", () => "KNOWLEDGE/notes.txt"],
    ["a linked directory", () => "KNOWLEDGE/peek/passport---0001.txt"],
  ])("does not carry `read` into another chat's folder: %s", async (_label, spelling) => {
    const { folderB } = await plantLinks();

    const answer = await readAs(CHAT_B, spelling(folderB));

    expect(answer).not.toContain(SECRET);
    expect(answer).toMatch(/THREW: Sandbox FS error \(ENOENT\)/);
  });

  it("does not list or search another chat's folder through a linked directory", async () => {
    await plantLinks();
    const { bridge } = await toolsOf(CHAT_B);

    expect(await bridge.listFiles!({ dir: "KNOWLEDGE/peek", cwd: agentWorkspace, maxFiles: 100 })).toEqual([]);
    expect(await searchAs(CHAT_B, "passport")).toEqual([]);
  });

  it("still follows a link to a file every chat may read", async () => {
    await plantLinks();

    expect(await readAs(CHAT_B, "KNOWLEDGE/opening-times.md")).toContain("open nine to five");
  });
});

describe("isAnotherChatsUpload", () => {
  const own = "0123456789abcdef0123456789abcdef";
  const other = "fedcba9876543210fedcba9876543210";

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
    expect(isAnotherChatsUpload(candidate, own)).toBe(hidden);
  });

  it("treats every upload as another chat's when the chat has no folder", () => {
    expect(isAnotherChatsUpload(`media/inbound/${own}/x.jpg`, undefined)).toBe(true);
    expect(isAnotherChatsUpload("KNOWLEDGE/x.md", undefined)).toBe(false);
  });
});

describe("a chat's folder name", () => {
  it("is a digest only this instance can compute: not a hash of the session key, and new under a new identity", () => {
    const own = chatUploadFolderName(CHAT_A)!;

    expect(own).toMatch(/^[0-9a-f]{32}$/);
    expect(chatUploadFolderName(` ${CHAT_A.toUpperCase()} `)).toBe(own);
    expect(chatUploadFolderName(CHAT_B)).not.toBe(own);
    // A list of phone numbers, hashed, would find a bare digest of the key.
    const bare = createHash("sha256").update(CHAT_A.toLowerCase()).digest("hex");
    expect(bare.startsWith(own.slice(0, 16))).toBe(false);
    // The key is the instance's: another identity names the same chat differently.
    rotateA2aInstanceIdentity();
    expect(chatUploadFolderName(CHAT_A)).toMatch(/^[0-9a-f]{32}$/);
    expect(chatUploadFolderName(CHAT_A)).not.toBe(own);
  });

  it("does not exist without an instance identity, and the chat's file then stays out of the jail", async () => {
    fs.rmSync(resolveA2aIdentityPath());
    const mediaPath = receivedFile("passport---0001.txt", SECRET);

    expect(chatUploadFolderName(CHAT_A)).toBeUndefined();
    const ctx = await visitorSends(CHAT_A, mediaPath);

    expect(ctx.MediaPath).toBe(mediaPath);
    expect(fs.existsSync(path.join(agentWorkspace, "media"))).toBe(false);
  });
});
