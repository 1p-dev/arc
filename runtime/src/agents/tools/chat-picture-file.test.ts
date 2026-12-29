import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PICTURE_MAX_INPUT_PIXELS } from "../../branding/transcode.js";
import { importChats } from "../../chat-catalog/store.js";
import { clearConfigCache, type PlayerOneConfig } from "../../config/config.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import {
  createProject,
  setProjectDefaultWorkspace,
  setProjectLink,
  setSessionProjectId,
} from "../../projects/store.js";
import type { TurnOrigin } from "../../sessions/message-origin.js";
import { requireWorkspaceAccess } from "../../workspaces/access.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";
import { type ChatPictureToolOptions, createChatPictureTool } from "./chat-picture-tool.js";

/** `chat_picture` with an image: which files it takes, from where, and in which turn. */
const CHAT = "agent:writer:aa:chat";
const CHAT_ELSEWHERE = "agent:writer:aa:elsewhere";
const AT = "2026-11-01T12:00:00.000Z";
const OPERATOR: TurnOrigin = { origin: "operator", passedOn: false };
const NOT_THERE = "in your own workspace or in the workspace of this chat's project";
const NOT_NOW = "can't read workspace files in this turn";
const NOT_AN_IMAGE = "PNG, JPEG or WebP image of at most 2 MB";
/** An agent is held to its allowlist, and one the config does not name has an empty one. */
const WRITER: PlayerOneConfig = { agents: { list: [{ id: "writer" }] } };
const onWindows = process.platform === "win32";

let root = "";
const at = (workspace: string, ...file: string[]) => path.join(root, "workspaces", workspace, ...file);

function addWorkspace(id: string, agentId: string | null = null): void {
  fs.mkdirSync(at(id), { recursive: true });
  getOrchestrationDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, localPath, isDefault, kind, agentId, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    )
    .run(id, `${id}-slug`, id, at(id), agentId ? "agent" : "workspace", agentId, AT, AT);
}

function addProject(name: string, workspaces: string[]): string {
  const { id } = createProject({ name });
  for (const entityId of workspaces) {
    addWorkspace(entityId);
    setProjectLink({ projectId: id, entityType: "workspace", entityId, access: "manage" });
  }
  setProjectDefaultWorkspace(id, workspaces[0]);
  return id;
}

const image = (edge = 64) => sharp({ create: { width: edge, height: edge, channels: 3, background: "#4f46e5" } });

const row = (sessionKey = CHAT) =>
  getPlayerOneDb()
    .prepare("SELECT avatarKind, avatarValue FROM session_index WHERE sessionKey = ?")
    .get(sessionKey) as { avatarKind: string | null; avatarValue: string | null };

function setImage(value: string, workspaceId?: string, options: ChatPictureToolOptions = {}, sessionKey?: string) {
  const tool = createChatPictureTool({
    agentSessionKey: CHAT,
    agentId: "writer",
    sandboxed: false,
    runId: "run-operator",
    ...options,
  });
  return tool.execute("call-1", { kind: "image", value, workspaceId, sessionKey });
}

async function expectRefused(asked: Promise<unknown>, words: string): Promise<void> {
  const error = await asked.then(
    () => null,
    (reason: Error) => reason,
  );
  expect(error?.message).toContain(words);
  // Nor does a refusal say where the workspaces are.
  expect(error?.message).not.toContain(root);
  expect(row()).toEqual({ avatarKind: null, avatarValue: null });
}

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chat-picture-file-")));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", root);
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", path.join(root, "1p.json"));
  fs.writeFileSync(path.join(root, "1p.json"), JSON.stringify(WRITER));
  clearConfigCache();
  resetRunTurnOriginsForTest();
  setOrchestrationDbPathForTests(path.join(root, "orchestration.db"));
  importChats(
    [CHAT, CHAT_ELSEWHERE].map((sessionKey) => ({
      sessionKey,
      sessionId: "s1",
      agentId: "writer",
      messageCount: 2,
      createdAt: AT,
      updatedAt: AT,
    })),
  );
  addWorkspace("ws-own", "writer");
  setSessionProjectId(CHAT, addProject("This one", ["ws-project", "ws-second"]));
  setSessionProjectId(CHAT_ELSEWHERE, addProject("Another", ["ws-other"]));
  addWorkspace("ws-colleague", "colleague");
  const png = await image().png().toBuffer();
  for (const id of ["ws-own", "ws-project", "ws-second", "ws-other", "ws-colleague"]) {
    fs.writeFileSync(at(id, "logo.png"), png);
  }
  holdRunTurnOrigin("run-operator", OPERATOR, CHAT);
});

afterEach(() => {
  resetRunTurnOriginsForTest();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  clearConfigCache();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the places an image may come from", () => {
  it("are the workspace of the chat's project, which is the default, and the agent's own", async () => {
    await setImage("logo.png");
    const first = row();
    expect(first).toMatchObject({ avatarKind: "image" });
    fs.rmSync(at("ws-project", "logo.png"));
    await setImage("logo.png", "ws-own");
    expect(row()).toMatchObject({ avatarKind: "image" });
    expect(row().avatarValue).not.toBe(first.avatarValue);
  });

  it("are not another project's workspace, by its id or its short name", async () => {
    await expectRefused(setImage("logo.png", "ws-other"), NOT_THERE);
    await expectRefused(setImage("logo.png", "ws-other-slug"), NOT_THERE);
  });

  it("are not another workspace the agent can read, nor another agent's own", async () => {
    const context = { agentId: "writer", sessionKey: CHAT, sandboxed: false };
    await expect(requireWorkspaceAccess("ws-second", context, "use")).resolves.toMatchObject({ access: { use: true } });
    await expectRefused(setImage("logo.png", "ws-second"), NOT_THERE);
    await expectRefused(setImage("logo.png", "ws-colleague"), NOT_THERE);
  });

  it("go by the chat the agent is in, not by the one whose picture it sets", async () => {
    await expectRefused(setImage("logo.png", "ws-other", {}, CHAT_ELSEWHERE), NOT_THERE);
    expect(row(CHAT_ELSEWHERE)).toMatchObject({ avatarKind: null });
    fs.rmSync(at("ws-other", "logo.png"));
    await setImage("logo.png", undefined, {}, CHAT_ELSEWHERE);
    expect(row(CHAT_ELSEWHERE)).toMatchObject({ avatarKind: "image" });
    expect(row()).toMatchObject({ avatarKind: null });
  });

  it("are left by no path", async () => {
    for (const value of ["../ws-other/logo.png", at("ws-other", "logo.png")]) {
      await expectRefused(setImage(value), NOT_THERE);
      await expectRefused(setImage(value, "ws-own"), NOT_THERE);
    }
  });

  it.skipIf(onWindows).each(["ws-own", "ws-project"])("are left by no link in %s", async (id) => {
    fs.symlinkSync(at("ws-other", "logo.png"), at(id, "linked.png"));
    fs.symlinkSync(at("ws-other"), at(id, "folder"));
    fs.linkSync(at("ws-other", "logo.png"), at(id, "second-name.png"));
    for (const value of ["linked.png", "folder/logo.png", "second-name.png"]) {
      await expectRefused(setImage(value, id), NOT_THERE);
    }
  });

  it("are never an address", async () => {
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    await expectRefused(setImage("https://example.com/logo.png"), "no such file");
    expect(fetched).not.toHaveBeenCalled();
  });
});

describe("the turn an image may be set in", () => {
  it("is one in which the agent may read the project's files", async () => {
    holdRunTurnOrigin("run-contact", { origin: "direct", passedOn: false }, CHAT);
    for (const runId of ["run-contact", "run-nobody-holds", undefined]) {
      await expectRefused(setImage("logo.png", undefined, { runId }), NOT_NOW);
      await expectRefused(setImage("logo.png", "ws-own", { runId }), NOT_NOW);
    }
  });

  it("is not one whose tools leave out reading a workspace file", async () => {
    const without: PlayerOneConfig[] = [
      { ...WRITER, tools: { deny: ["workspace_read_file"] } },
      { ...WRITER, gateway: { tools: { deny: ["workspace_read_file"] } } },
      { agents: { list: [{ id: "writer", tools: { allow: ["chat_picture"] } }] } },
      { agents: { list: [{ id: "writer", tools: { alsoAllow: ["chat_picture"] } }] } },
      { agents: { list: [{ id: "writer", tools: { profile: "full", alsoAllow: ["chat_picture"] } }] } },
      { agents: { list: [{ id: "colleague" }] } },
    ];
    for (const config of without) {
      await expectRefused(setImage("logo.png", undefined, { config }), NOT_NOW);
    }
    const enough: PlayerOneConfig[] = [
      { ...WRITER, tools: { deny: ["web_fetch"] } },
      { agents: { list: [{ id: "writer", tools: { alsoAllow: ["chat_picture", "workspace_read_file"] } }] } },
    ];
    for (const config of enough) {
      await expect(setImage("logo.png", undefined, { config })).resolves.toBeDefined();
    }
    expect(row()).toMatchObject({ avatarKind: "image" });
  });

  it("is not a sandboxed agent's", async () => {
    await expectRefused(setImage("logo.png", "ws-own", { sandboxed: true }), NOT_NOW);
  });
});

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body) >>> 0);
  return Buffer.concat([length, body, crc]);
}

/** A valid picture of a few KB that would take more pixels than are allowed. */
function pngOverThePixelLimit(): Buffer {
  const side = Math.sqrt(PICTURE_MAX_INPUT_PIXELS) + 1;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header[8] = 1;
  return Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
    pngChunk("IHDR", header),
    pngChunk("IDAT", zlib.deflateSync(Buffer.alloc((Math.ceil(side / 8) + 1) * side), { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("the image", () => {
  it.each(["png", "jpeg", "webp"] as const)("is a %s by its bytes, kept small without metadata", async (type) => {
    const photo = await image(400)
      .toFormat(type)
      .withExif({ IFD0: { Make: "Camera Co" } })
      .toBuffer();
    expect((await sharp(photo).metadata()).exif).toBeDefined();
    fs.writeFileSync(at("ws-project", "notes.txt"), photo);
    await setImage("notes.txt");
    const kept = fs.readFileSync(path.join(root, "chat-pictures", `${row().avatarValue}.webp`));
    const metadata = await sharp(kept).metadata();
    expect(metadata).toMatchObject({ format: "webp", width: 250, height: 250 });
    expect(metadata.exif).toBeUndefined();
  });

  it("is no other type, whatever its name, not broken, and not too large in bytes or pixels", async () => {
    const png = await image().png().toBuffer();
    const refused = {
      gif: await image().gif().toBuffer(),
      svg: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>'),
      text: Buffer.from("not a picture"),
      empty: Buffer.alloc(0),
      broken: png.subarray(0, 12),
      bytes: Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024)]),
      pixels: pngOverThePixelLimit(),
    };
    expect(refused.pixels.length).toBeLessThan(2 * 1024 * 1024);
    for (const bytes of Object.values(refused)) {
      fs.writeFileSync(at("ws-project", "picture.png"), bytes);
      await expectRefused(setImage("picture.png"), NOT_AN_IMAGE);
    }
    expect(fs.existsSync(path.join(root, "chat-pictures"))).toBe(false);
  });

  it("waits in the one line for images, which has eight places", async () => {
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => setImage("logo.png")));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(8);
    expect(fs.readdirSync(path.join(root, "chat-pictures"))).toEqual([`${row().avatarValue}.webp`]);
  });
});
