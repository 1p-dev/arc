import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPictureTool } from "../agents/tools/chat-picture-tool.js";
import { importChats } from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { ensureSessionPictureColumns } from "../player-one-db/session-picture-schema.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { CHAT_TRASH_TYPE } from "../trash/types.js";
import {
  scheduleChatPictureSweep,
  settleChatPictureFile,
  sweepChatPictureFiles,
  writeChatPictureFile,
} from "./chat-picture-files.js";
import { handleChatPictureRequest } from "./chat-picture-route.js";
import { sidebarChatPictureHandlers } from "./chat-picture-rpc.js";
import { dropPictureOfReplacedChat, setChatPicture } from "./chat-picture.js";

const events = vi.hoisted(() => ({ sent: [] as unknown[][] }));

vi.mock("../infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitSessionIndexUpdated: (...args: unknown[]) => events.sent.push(args),
}));

const work = vi.hoisted(() => ({ decoded: 0, running: 0, most: 0 }));

vi.mock("../agents/avatar-upload.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/avatar-upload.js")>();
  return {
    ...actual,
    decodeAvatarUploadDataUrl: (url: string) => {
      work.decoded += 1;
      return actual.decodeAvatarUploadDataUrl(url);
    },
  };
});

vi.mock("../branding/transcode.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../branding/transcode.js")>();
  return {
    ...actual,
    encodeAvatarWebp: async (bytes: Buffer, maxEdge: number) => {
      work.running += 1;
      work.most = Math.max(work.most, work.running);
      try {
        return await actual.encodeAvatarWebp(bytes, maxEdge);
      } finally {
        work.running -= 1;
      }
    },
  };
});

const CHAT = "agent:main:aa:chat";
const AT = "2026-11-01T12:00:00.000Z";
const LETTERS = { avatarKind: "initials", avatarValue: null };
let root = "";

function addChat(sessionKey: string): void {
  importChats([{ sessionKey, sessionId: "s1", agentId: "main", messageCount: 2, createdAt: AT, updatedAt: AT }]);
}

const row = (sessionKey = CHAT) =>
  getPlayerOneDb()
    .prepare("SELECT avatarKind, avatarValue, updatedAt FROM session_index WHERE sessionKey = ?")
    .get(sessionKey);

const files = () => {
  const dir = path.join(root, "chat-pictures");
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
};

async function dataUrl(edge = 400, format: "webp" | "png" | "jpeg" | "gif" = "webp"): Promise<string> {
  const image = sharp({ create: { width: edge, height: edge, channels: 3, background: "#4f46e5" } });
  return `data:image/${format};base64,${(await image.toFormat(format).toBuffer()).toString("base64")}`;
}

async function get(url: string, method = "GET") {
  const answer = { status: 0, headers: {} as Record<string, unknown>, body: undefined as Buffer | string | undefined };
  const res = {
    writeHead: (status: number, headers: Record<string, unknown>) => Object.assign(answer, { status, headers }),
    end: (body?: Buffer | string) => Object.assign(answer, { body }),
  } as unknown as ServerResponse;
  const handled = await handleChatPictureRequest({ url, method } as IncomingMessage, res);
  return { handled, ...answer };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-picture-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", root);
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", path.join(root, "1p.json"));
  clearConfigCache();
  events.sent = [];
  Object.assign(work, { decoded: 0, running: 0, most: 0 });
  setPlayerOneDbPathForTests(":memory:");
  ensureSessionPictureColumns(getPlayerOneDb());
  addChat(CHAT);
});

afterEach(() => {
  vi.useRealTimers();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  clearConfigCache();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("setChatPicture", () => {
  it("wears an icon, then its letters again, and leaves the chat's times alone", async () => {
    expect(await setChatPicture(CHAT, { kind: "icon", value: "lucide:zap" })).toEqual({
      avatarKind: "icon",
      avatarValue: "lucide:zap",
    });
    expect(row()).toEqual({ avatarKind: "icon", avatarValue: "lucide:zap", updatedAt: AT });
    expect(await setChatPicture(CHAT, { kind: "initials" })).toEqual(LETTERS);
    expect(row()).toEqual({ avatarKind: null, avatarValue: null, updatedAt: AT });
    expect(events.sent).toEqual([
      [CHAT, { action: "picture" }],
      [CHAT, { action: "picture" }],
    ]);
  });

  it("refuses an icon that is no icon's name, and one this instance cannot fetch", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    for (const value of ["", "zap", "lucide:no-such-icon", "mdi:../../secret", "https://example.com/a.svg"]) {
      await expect(setChatPicture(CHAT, { kind: "icon", value }), value).rejects.toThrow("not an icon name");
    }
    await expect(setChatPicture(CHAT, { kind: "icon", value: "mdi:rocket" })).rejects.toThrow("could not be found");
    expect(row()).toMatchObject({ avatarKind: null });
    expect(events.sent).toEqual([]);
  });

  it("keeps an image small, under a name that says nothing, and drops the one it replaces", async () => {
    const first = await setChatPicture(CHAT, { kind: "image", dataUrl: await dataUrl() });
    expect(first.avatarValue).toMatch(/^[0-9a-f]{48}$/);
    expect(files()).toEqual([`${first.avatarValue}.webp`]);
    const kept = await sharp(path.join(root, "chat-pictures", files()[0])).metadata();
    expect(kept).toMatchObject({ format: "webp", width: 250, height: 250 });

    const second = await setChatPicture(CHAT, { kind: "image", dataUrl: await dataUrl(64) });
    expect(second.avatarValue).not.toBe(first.avatarValue);
    expect(files()).toEqual([`${second.avatarValue}.webp`]);
    await setChatPicture(CHAT, { kind: "initials" });
    expect(files()).toEqual([]);
  });

  it.each(["png", "jpeg", "webp"] as const)("takes a person's %s and keeps a WebP", async (format) => {
    const { avatarValue } = await setChatPicture(CHAT, { kind: "image", dataUrl: await dataUrl(400, format) });
    const kept = await sharp(path.join(root, "chat-pictures", `${avatarValue}.webp`)).metadata();
    expect(kept).toMatchObject({ format: "webp", width: 250, height: 250 });
  });

  it("goes by the bytes and not by what the address says of them", async () => {
    const gif = (await dataUrl(64, "gif")).replace("image/gif", "image/png");
    const svg = `data:image/png;base64,${Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>").toString("base64")}`;
    for (const url of [gif, svg]) {
      await expect(setChatPicture(CHAT, { kind: "image", dataUrl: url })).rejects.toThrow("PNG, JPEG or WebP image");
    }
    const png = (await dataUrl(64, "png")).replace("image/png", "image/webp");
    expect(await setChatPicture(CHAT, { kind: "image", dataUrl: png })).toMatchObject({ avatarKind: "image" });
  });

  it("refuses another format, broken bytes and too many bytes", async () => {
    const broken = `data:image/webp;base64,${Buffer.from("RIFF0000WEBPnothing").toString("base64")}`;
    const large = `data:image/webp;base64,${Buffer.alloc(2 * 1024 * 1024 + 1).toString("base64")}`;
    for (const url of [await dataUrl(64, "gif"), broken, large, "data:text/html;base64,aGk=", "nothing"]) {
      await expect(setChatPicture(CHAT, { kind: "image", dataUrl: url })).rejects.toThrow("WebP image of at most 2 MB");
    }
    expect(files()).toEqual([]);
  });

  it("decodes nothing that is too long, malformed, or for a chat that is not there", async () => {
    const good = await dataUrl(64);
    const tooLong = `data:image/webp;base64,${"A".repeat(4 * 1024 * 1024)}`;
    for (const url of [tooLong, `${good}*`, good.replace("base64,", "base64,\n")]) {
      await expect(setChatPicture(CHAT, { kind: "image", dataUrl: url })).rejects.toThrow("WebP image of at most 2 MB");
    }
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    const missing = "agent:main:aa:missing";
    await expect(setChatPicture(missing, { kind: "image", dataUrl: good })).rejects.toThrow("no such chat");
    await expect(setChatPicture(missing, { kind: "icon", value: "mdi:rocket" })).rejects.toThrow("no such chat");
    expect(work.decoded).toBe(0);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("converts images one after another, and turns away more than may wait", async () => {
    const image = { kind: "image", dataUrl: await dataUrl(64) } as const;
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => setChatPicture(CHAT, image)));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(8);
    expect(work.most).toBe(1);
    expect(files()).toHaveLength(1);
    await expect(setChatPicture(CHAT, image)).resolves.toMatchObject({ avatarKind: "image" });
  });

  it("makes no chat and leaves no file behind when there is no such chat", async () => {
    const missing = "agent:main:aa:missing";
    const image = { kind: "image", dataUrl: await dataUrl(64) } as const;
    await expect(setChatPicture(missing, image)).rejects.toThrow("no such chat");
    getPlayerOneDb().prepare("UPDATE session_index SET deletedAt = ? WHERE sessionKey = ?").run(AT, CHAT);
    await expect(setChatPicture(CHAT, { kind: "icon", value: "lucide:zap" })).rejects.toThrow("no such chat");
    expect(row(missing)).toBeUndefined();
    expect(files()).toEqual([]);
  });

  it("leaves a chat in the Trash as it is", async () => {
    await setChatPicture(CHAT, { kind: "icon", value: "lucide:zap" });
    getPlayerOneDb()
      .prepare(
        `INSERT INTO trash_index (entityType, entityKey, projectId, deletedAt, snapshotVersion, snapshotJson)
         VALUES (?, ?, ?, ?, 1, ?)`,
      )
      .run(CHAT_TRASH_TYPE, CHAT, DEFAULT_PROJECT_ID, AT, JSON.stringify({ currentSessionId: "s1" }));
    await expect(setChatPicture(CHAT, { kind: "initials" })).rejects.toThrow("no such chat");
    expect(row()).toMatchObject({ avatarKind: "icon", avatarValue: "lucide:zap" });
  });

  it("goes with its file when the key is given to another chat, and stays for the same one", async () => {
    await setChatPicture(CHAT, { kind: "image", dataUrl: await dataUrl(64) });
    // The sweep it asks for runs here, not in the middle of a later test.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    dropPictureOfReplacedChat(CHAT, "s1");
    expect(row()).toMatchObject({ avatarKind: "image" });
    dropPictureOfReplacedChat(CHAT, "s-imported");
    expect(row()).toMatchObject({ avatarKind: null, avatarValue: null });
    expect(files()).toHaveLength(1);
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    await vi.waitFor(() => expect(files()).toEqual([]));
  });
});

describe("GET /__avatars__/chats/<name>.webp", () => {
  it("serves the image a chat wears, as a private WebP, and nothing once no chat wears it", async () => {
    const { avatarValue } = await setChatPicture(CHAT, { kind: "image", dataUrl: await dataUrl(64) });
    const url = `/__avatars__/chats/${avatarValue}.webp`;
    const served = await get(url);
    expect(served).toMatchObject({ handled: true, status: 200 });
    expect(served.headers).toMatchObject({ "Content-Type": "image/webp", "X-Content-Type-Options": "nosniff" });
    expect(String(served.headers["Cache-Control"])).toContain("private");
    expect(await get(url, "HEAD")).toMatchObject({ status: 200, body: undefined });
    expect(await get(url, "PUT")).toMatchObject({ handled: true, status: 405 });

    getPlayerOneDb().prepare("DELETE FROM session_index WHERE sessionKey = ?").run(CHAT);
    expect(files()).toHaveLength(1);
    expect(await get(url)).toMatchObject({ status: 404 });
  });

  it("does not serve the image of a chat in the Trash, and serves it again after a restore", async () => {
    const { avatarValue } = await setChatPicture(CHAT, { kind: "image", dataUrl: await dataUrl(64) });
    const url = `/__avatars__/chats/${avatarValue}.webp`;
    const setDeletedAt = (at: string | null) =>
      getPlayerOneDb().prepare("UPDATE session_index SET deletedAt = ? WHERE sessionKey = ?").run(at, CHAT);
    setDeletedAt(AT);
    expect(await get(url)).toMatchObject({ status: 404 });
    await sweepChatPictureFiles();
    setDeletedAt(null);
    expect(await get(url)).toMatchObject({ status: 200 });
  });

  it("serves nothing but the small WebP that was written", async () => {
    const { avatarValue } = await setChatPicture(CHAT, { kind: "image", dataUrl: await dataUrl(64) });
    const file = path.join(root, "chat-pictures", `${avatarValue}.webp`);
    const written = fs.readFileSync(file);
    for (const bytes of [Buffer.from("<html></html>"), Buffer.concat([written, Buffer.alloc(600 * 1024)])]) {
      fs.writeFileSync(file, bytes);
      expect(await get(`/__avatars__/chats/${avatarValue}.webp`)).toMatchObject({ status: 404 });
    }
  });

  it("answers no other name, and leaves other paths to their own handlers", async () => {
    fs.writeFileSync(path.join(root, "secret.webp"), "secret");
    for (const name of ["..%2Fsecret", "a".repeat(48), CHAT, "A".repeat(48)]) {
      expect(await get(`/__avatars__/chats/${name}.webp`), name).toMatchObject({ handled: true, status: 404 });
    }
    expect(await get("/__avatars__/chats")).toMatchObject({ handled: false });
    expect(await get("/__avatars__/projects/p1.webp")).toMatchObject({ handled: false });
  });

  it.skipIf(process.platform === "win32")("never reads through a link in the image's place", async () => {
    const { avatarValue } = await setChatPicture(CHAT, { kind: "image", dataUrl: await dataUrl(64) });
    const file = path.join(root, "chat-pictures", `${avatarValue}.webp`);
    fs.writeFileSync(path.join(root, "secret"), "secret");
    fs.rmSync(file);
    fs.symlinkSync(path.join(root, "secret"), file);
    expect(await get(`/__avatars__/chats/${avatarValue}.webp`)).toMatchObject({ status: 404 });
  });
});

describe("the files of images", () => {
  const leaveFile = (name: string) => {
    fs.mkdirSync(path.join(root, "chat-pictures"), { recursive: true });
    fs.writeFileSync(path.join(root, "chat-pictures", name), "x");
  };

  it("are swept once no chat needs them: a deleted chat's, and what a crash left", async () => {
    const { avatarValue } = await setChatPicture(CHAT, { kind: "image", dataUrl: await dataUrl(64) });
    leaveFile(`${"b".repeat(48)}.webp`);
    leaveFile(`${"c".repeat(48)}.webp.1.half.tmp`);
    await sweepChatPictureFiles();
    expect(files()).toEqual([`${avatarValue}.webp`]);

    getPlayerOneDb().prepare("DELETE FROM session_index WHERE sessionKey = ?").run(CHAT);
    scheduleChatPictureSweep(0);
    scheduleChatPictureSweep(0);
    await vi.waitFor(() => expect(files()).toEqual([]));
  });

  it("are kept from the sweep while their chat is being saved", async () => {
    const name = await writeChatPictureFile(Buffer.from("x"));
    await sweepChatPictureFiles();
    expect(files()).toEqual([`${name}.webp`]);
    settleChatPictureFile(name);
    await sweepChatPictureFiles();
    expect(files()).toEqual([]);
  });

  it("are not removed with one chat's change while another chat has the same one", async () => {
    const { avatarValue } = await setChatPicture(CHAT, { kind: "image", dataUrl: await dataUrl(64) });
    addChat("agent:main:aa:other");
    getPlayerOneDb()
      .prepare("UPDATE session_index SET avatarKind = 'image', avatarValue = ? WHERE sessionKey = ?")
      .run(avatarValue, "agent:main:aa:other");
    await setChatPicture(CHAT, { kind: "initials" });
    expect(files()).toEqual([`${avatarValue}.webp`]);
  });
});

describe("sidebar.chats.set_picture", () => {
  async function call(params: Record<string, unknown>) {
    const answers: Array<{ ok: boolean; payload?: unknown }> = [];
    await sidebarChatPictureHandlers["sidebar.chats.set_picture"]({
      params,
      respond: (ok: boolean, payload?: unknown) => {
        answers.push({ ok, payload });
      },
    } as never);
    expect(answers).toHaveLength(1);
    return answers[0];
  }

  it("changes the chat it names and answers with the picture", async () => {
    expect(await call({ sessionKey: CHAT, picture: { kind: "icon", value: "lucide:bot" } })).toEqual({
      ok: true,
      payload: { ok: true, avatarKind: "icon", avatarValue: "lucide:bot" },
    });
  });

  it("refuses a request it cannot read, and the memory agent's own chats", async () => {
    const reserved = "agent:engram:aa:chat";
    addChat(reserved);
    const icon = { kind: "icon", value: "lucide:bot" };
    for (const params of [
      { picture: icon },
      { sessionKey: "agent:main:", picture: icon },
      { sessionKey: CHAT },
      { sessionKey: CHAT, picture: { kind: "image", value: "a-name-somebody-made-up" } },
      { sessionKey: CHAT, picture: { kind: "photo" } },
      { sessionKey: reserved, picture: icon },
    ]) {
      expect(await call(params), JSON.stringify(params)).toMatchObject({ ok: false });
    }
    expect([row(), row(reserved)]).toEqual([
      expect.objectContaining({ avatarKind: null }),
      expect.objectContaining({ avatarKind: null }),
    ]);
  });
});

describe("chat_picture", () => {
  it("changes the agent's own chat, and no other in a turn it knows nothing of", async () => {
    addChat("agent:main:aa:other");
    const tool = createChatPictureTool({ agentSessionKey: CHAT });
    const icon = { kind: "icon", value: "lucide:zap" };
    await tool.execute("call-1", icon);
    const other = { ...icon, sessionKey: "agent:main:aa:other" };
    await expect(tool.execute("call-2", other)).rejects.toThrow("in this turn");
    expect(row()).toMatchObject({ avatarKind: "icon", avatarValue: "lucide:zap" });
    expect(row("agent:main:aa:other")).toMatchObject({ avatarKind: null });
  });

  it("finds its chat however the key is spelled", async () => {
    const tool = createChatPictureTool({ agentSessionKey: ` ${CHAT.toUpperCase()} ` });
    await tool.execute("call-1", { kind: "icon", value: "lucide:bot" });
    expect(row()).toMatchObject({ avatarValue: "lucide:bot" });

    addChat("agent:main:main");
    await createChatPictureTool({ agentSessionKey: "main" }).execute("call-2", { kind: "icon", value: "lucide:zap" });
    expect(row("agent:main:main")).toMatchObject({ avatarValue: "lucide:zap" });
  });

  it("takes no image as text or without knowing its agent, and needs a chat", async () => {
    const tool = createChatPictureTool({ agentSessionKey: CHAT });
    const image = { kind: "image", value: await dataUrl(64) };
    await expect(tool.execute("call-1", image)).rejects.toThrow("only from an agent");
    await expect(tool.execute("call-1", { ...image, kind: "photo" })).rejects.toThrow("icon, image or initials");
    expect(row()).toMatchObject({ avatarKind: null });
    await expect(tool.execute("call-2", { kind: "icon" })).rejects.toThrow("value required");
    await expect(createChatPictureTool().execute("call-3", { kind: "initials" })).rejects.toThrow("current chat");
  });
});
