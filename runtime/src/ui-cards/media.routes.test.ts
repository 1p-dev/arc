/**
 * The URLs a card's handles resolve to, served by the REAL routes: the
 * workspace-file handler (`gateway/player-one-http/handler.ts`) verifies the
 * signature `resolveMediaUrl` makes with the key the real pairing store hands
 * the read path, and serves the file; the avatar handler
 * (`gateway/player-one-http/routes.ts`) serves the face at the path it builds.
 * Nothing between is doubled except the workspace lookup and the response
 * object, so a drift in the route path, the query names, the signed message,
 * the window or the token reader fails here.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAgentAvatarImageCacheForTests } from "../agents/avatar-http-image.js";
import { createAgentAvatarHttpHandler } from "../gateway/player-one-http/routes.js";
import {
  checkMediaSource,
  defaultCardMediaDeps,
  resolveCardsForReader,
  resolveMediaUrl,
  SIGNED_URL_WINDOW_SECONDS,
} from "./media.js";
import type { CardRecord } from "./types.js";

const workspaceDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cards-media-ws-")));

vi.mock("../workspaces/manager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../workspaces/manager.js")>();
  return {
    ...actual,
    workspaceGet: async (id: string) => (id === "ws-1" ? { id: "ws-1", localPath: workspaceDir } : null),
  };
});

const { jobsHttpHandler } = await import("../gateway/player-one-http/handler.js");

const RUNTIME_TOKEN = "runtime-shared-token-for-card-media"; // secret-scan-ok: test fixture
const READER = { id: "device-reader", token: "device-reader-token-0123456789" }; // secret-scan-ok: test fixture
const REVOKED = { id: "device-revoked", token: "device-revoked-token-0123456789" }; // secret-scan-ok: test fixture
const ORIGIN = "https://ai.example.org";

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082",
  "hex",
);

let stateDir = "";
const previous: Record<string, string | undefined> = {};

function pairedDevice(id: string, token: string, revokedAtMs?: number) {
  return {
    deviceId: id,
    publicKey: `${id}-key`,
    role: "operator",
    roles: ["operator"],
    scopes: ["operator.read"],
    tokens: {
      operator: {
        token,
        role: "operator",
        scopes: ["operator.read"],
        createdAtMs: 1,
        ...(revokedAtMs ? { revokedAtMs } : {}),
      },
    },
    createdAtMs: 1,
    approvedAtMs: 1,
  };
}

type Served = { status: number; headers: Record<string, unknown>; body: Buffer };

/** One GET through the real jobs handler, by the path and query of `url`. */
async function get(url: string): Promise<Served> {
  const parsed = new URL(url);
  const req = Readable.from([]) as unknown as Record<string, unknown>;
  req.method = "GET";
  req.url = `${parsed.pathname}${parsed.search}`;
  req.headers = {};
  req.socket = { remoteAddress: "127.0.0.1" };
  const served: Served = { status: 0, headers: {}, body: Buffer.alloc(0) };
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve) => {
    const res = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(Buffer.from(chunk));
        callback();
      },
      final(callback) {
        callback();
        resolve();
      },
    }) as Writable & Record<string, unknown>;
    res.headersSent = false;
    res.setHeader = () => {};
    res.writeHead = (status: number, headers: Record<string, unknown> = {}) => {
      served.status = status;
      served.headers = headers;
      return res;
    };
    const end = res.end.bind(res);
    res.end = ((chunk?: unknown) => {
      if (typeof chunk === "string" || Buffer.isBuffer(chunk)) {
        chunks.push(Buffer.from(chunk));
      }
      return end();
    }) as typeof res.end;
    void jobsHttpHandler(req as never, res as never);
  });
  served.body = Buffer.concat(chunks);
  return served;
}

function write(relative: string, content: Buffer): void {
  const target = path.join(workspaceDir, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function card(data: Record<string, unknown>): CardRecord {
  return {
    version: "v0.9.1",
    catalogue: "player-one-chat@1",
    uiId: "ui_abcdefghijklmnopqrst",
    sessionKey: "agent:main:project:p1:abc",
    projectId: "p1",
    title: "T",
    spec: {
      components: [
        { id: "root", component: "Column", children: ["pic", "face"] },
        { id: "pic", component: "Image", url: { path: "/pic" } },
        { id: "face", component: "Image", url: { path: "/face" } },
      ],
    },
    data,
    finalActions: [],
    wait: false,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: "main",
    notes: null,
    createdAt: "t0",
    updatedAt: "t0",
    answeredEntryId: null,
  };
}

/** The read path with the real pairing store and clock, the instance's address and the session's workspace given. */
const readDeps = {
  ...defaultCardMediaDeps,
  origin: () => ORIGIN,
  workspaceFor: async () => "ws-1",
};

beforeAll(() => {
  stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cards-media-state-")));
  fs.mkdirSync(path.join(stateDir, "devices"), { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "devices", "paired.json"),
    JSON.stringify({
      [READER.id]: pairedDevice(READER.id, READER.token),
      [REVOKED.id]: pairedDevice(REVOKED.id, REVOKED.token, 5),
    }),
  );
  write("media/cat.png", PNG);
  write("Photos/My Cat (2) & co.png", PNG);
});

afterAll(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.rmSync(workspaceDir, { recursive: true, force: true });
});

beforeEach(() => {
  for (const name of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_GATEWAY_TOKEN", "CLAWDBOT_GATEWAY_TOKEN"]) {
    previous[name] = process.env[name];
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_GATEWAY_TOKEN = RUNTIME_TOKEN; // secret-scan-ok: test fixture
  delete process.env.CLAWDBOT_GATEWAY_TOKEN;
});

afterEach(() => {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

describe("a { workspace } handle, through the real workspace-file route", () => {
  it("is served to the reader's device, signed with the key the pairing store gives the read path", async () => {
    const [resolved] = await resolveCardsForReader(
      [card({ pic: { workspace: "media/cat.png" } })],
      { deviceId: READER.id },
      readDeps,
    );
    const url = String(resolved?.data.pic);
    expect(url.startsWith(`${ORIGIN}/__jobs__/workspace-file?`)).toBe(true);
    const served = await get(url);
    expect(served.status).toBe(200);
    expect(served.body.equals(PNG)).toBe(true);
  });

  it("serves a name with spaces, brackets and an ampersand", async () => {
    const url = resolveMediaUrl(
      { workspace: "Photos/My Cat (2) & co.png" },
      {
        origin: ORIGIN,
        workspaceId: "ws-1",
        signer: { deviceId: READER.id, token: READER.token }, // secret-scan-ok: test fixture
        nowSeconds: Math.floor(Date.now() / 1000),
      },
    );
    const served = await get(url ?? "");
    expect(served.status).toBe(200);
    expect(served.body.equals(PNG)).toBe(true);
  });

  it("is refused without the signature, for another file, past its window, or once the device is revoked", async () => {
    const signer = { deviceId: READER.id, token: READER.token }; // secret-scan-ok: test fixture
    const now = Math.floor(Date.now() / 1000);
    const good = new URL(
      resolveMediaUrl(
        { workspace: "media/cat.png" },
        { origin: ORIGIN, workspaceId: "ws-1", signer, nowSeconds: now },
      ) ?? "",
    );
    // Control: the same URL is served.
    expect((await get(good.toString())).status).toBe(200);

    const unsigned = new URL(good);
    unsigned.searchParams.delete("sig");
    expect((await get(unsigned.toString())).status).toBe(401);

    const otherFile = new URL(good);
    otherFile.searchParams.set("path", "Photos/My Cat (2) & co.png");
    expect((await get(otherFile.toString())).status).toBe(401);

    const old = resolveMediaUrl(
      { workspace: "media/cat.png" },
      { origin: ORIGIN, workspaceId: "ws-1", signer, nowSeconds: now - SIGNED_URL_WINDOW_SECONDS * 3 },
    );
    expect((await get(old ?? "")).status).toBe(401);

    const revoked = resolveMediaUrl(
      { workspace: "media/cat.png" },
      { origin: ORIGIN, workspaceId: "ws-1", signer: { deviceId: REVOKED.id, token: REVOKED.token }, nowSeconds: now }, // secret-scan-ok: test fixture
    );
    expect((await get(revoked ?? "")).status).toBe(401);
  });

  it("is not signed for a revoked or unknown device: the read path gives it the placeholder", async () => {
    for (const deviceId of [REVOKED.id, "device-nobody", null]) {
      const [resolved] = await resolveCardsForReader(
        [card({ pic: { workspace: "media/cat.png" } })],
        { deviceId },
        readDeps,
      );
      expect(resolved?.data.pic).toBeNull();
    }
  });

  it("refuses every escape before a URL is ever built", () => {
    for (const workspace of ["../cards-media-state/devices/paired.json", "/etc/passwd", ".env", "media/../../x.png"]) {
      expect(checkMediaSource({ workspace }).ok).toBe(false);
      expect(
        resolveMediaUrl(
          { workspace },
          { origin: ORIGIN, workspaceId: "ws-1", signer: { deviceId: READER.id, token: READER.token }, nowSeconds: 1 }, // secret-scan-ok: test fixture
        ),
      ).toBeNull();
    }
  });
});

describe("an { avatar } handle, through the real avatar route", () => {
  let avatarState = "";

  beforeEach(async () => {
    clearAgentAvatarImageCacheForTests();
    avatarState = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cards-media-avatar-")));
    const agentWorkspace = path.join(avatarState, "workspaces", "main");
    fs.mkdirSync(agentWorkspace, { recursive: true });
    const sharp = (await import("sharp")).default;
    fs.writeFileSync(
      path.join(agentWorkspace, "avatar.webp"),
      await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 200, g: 10, b: 10 } } })
        .webp()
        .toBuffer(),
    );
    fs.mkdirSync(path.join(avatarState, "agents", "main"), { recursive: true });
    fs.writeFileSync(
      path.join(avatarState, "agents", "main", "agent.json"),
      JSON.stringify({ agent: { id: "main", workspace: agentWorkspace } }),
    );
  });

  afterEach(() => {
    clearAgentAvatarImageCacheForTests();
    fs.rmSync(avatarState, { recursive: true, force: true });
  });

  it("is the path the route serves the agent's face at", async () => {
    const [resolved] = await resolveCardsForReader([card({ face: { avatar: "Main" } })], { deviceId: null }, readDeps);
    const url = new URL(String(resolved?.data.face));
    expect(url.origin).toBe(ORIGIN);
    const handler = createAgentAvatarHttpHandler({ stateDir: avatarState, logger: { warn: () => {} } });
    const recorded: { status: number; body?: unknown } = { status: 0 };
    const res = {
      writeHead(status: number) {
        recorded.status = status;
        return res;
      },
      end(body?: unknown) {
        recorded.body = body;
        return res;
      },
    };
    await handler({ url: `${url.pathname}${url.search}`, method: "GET", headers: {} }, res);
    expect(recorded.status).toBe(200);
    expect(Buffer.isBuffer(recorded.body) && recorded.body.length > 0).toBe(true);
  });
});
