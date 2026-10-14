/**
 * The read route, served by the REAL avatar handler
 * (`gateway/player-one-http/routes.ts`, `createAgentAvatarHttpHandler`) on a real
 * HTTP server, reading the folder the store writes (`PLAYER_ONE_STATE_DIR`'s
 * runtime cache). It serves a kept picture as the type its bytes were sniffed
 * as, and nothing else: not the folder's secret, not a half-written file, not
 * a link out of the folder, not a path that steps anywhere.
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentAvatarHttpHandler } from "../gateway/player-one-http/routes.js";
import { resolveWebPicturesDir, WEB_PICTURE_URL_PREFIX } from "./files.js";
import { parseWebPicturePath } from "./route.js";
import { jpeg, png } from "./web-pictures.test-helpers.js";

const KEY = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba9876543210fedcba9876543210";
const PHOTO = jpeg(1200, 800);

let stateDir = "";
let dir = "";
let server: http.Server;
let port = 0;

type Answer = { status: number; headers: http.IncomingHttpHeaders; body: Buffer };

/** One request with the path exactly as written: no client-side normalisation of dots or escapes. */
function request(rawPath: string, method = "GET", headers: Record<string, string> = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: rawPath, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

beforeAll(async () => {
  stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "web-pictures-route-")));
  dir = path.join(stateDir, "cache", "web-pictures");
  const handler = createAgentAvatarHttpHandler({ stateDir, logger: { warn: () => {} } });
  server = http.createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  vi.unstubAllEnvs();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

beforeEach(() => {
  // Per test: the runner restores stubbed variables after each one.
  vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${KEY}.jpg`), PHOTO, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, `${OTHER}.png`), png(300, 200), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, ".key"), "a".repeat(64), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, `${KEY}.jpg.0a1b2c.tmp`), Buffer.from("half written"));
});

describe("serving a kept picture", () => {
  it("is under the state dir's runtime cache", () => {
    expect(resolveWebPicturesDir()).toBe(dir);
  });

  it("serves the bytes as their sniffed type, with nosniff, a sandbox and a day's cache", async () => {
    const answer = await request(`${WEB_PICTURE_URL_PREFIX}/${KEY}/sony-headphones.jpg`);
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual(PHOTO);
    expect(answer.headers["content-type"]).toBe("image/jpeg");
    expect(answer.headers["x-content-type-options"]).toBe("nosniff");
    expect(answer.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
    expect(answer.headers["cache-control"]).toBe("public, max-age=86400");
    expect(answer.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(answer.headers["content-length"]).toBe(String(PHOTO.length));
    // Any readable name finds the same picture: the name is decoration.
    expect((await request(`${WEB_PICTURE_URL_PREFIX}/${KEY}/picture.jpg`)).body).toEqual(PHOTO);
    // A query (a cache-buster) changes nothing.
    expect((await request(`${WEB_PICTURE_URL_PREFIX}/${KEY}/picture.jpg?v=2`)).status).toBe(200);
  });

  it("answers HEAD without the body, and a matching ETag with 304", async () => {
    const head = await request(`${WEB_PICTURE_URL_PREFIX}/${OTHER}/chart.png`, "HEAD");
    expect(head.status).toBe(200);
    expect(head.body.length).toBe(0);
    expect(head.headers["content-type"]).toBe("image/png");
    const etag = String(head.headers.etag);
    const again = await request(`${WEB_PICTURE_URL_PREFIX}/${OTHER}/chart.png`, "GET", { "If-None-Match": etag });
    expect(again.status).toBe(304);
    expect(again.body.length).toBe(0);
  });

  it("serves nothing last used more than a week ago, and renews what it serves after a day", async () => {
    const file = path.join(dir, `${KEY}.jpg`);
    const eightDaysAgo = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(file, eightDaysAgo, eightDaysAgo);
    expect((await request(`${WEB_PICTURE_URL_PREFIX}/${KEY}/picture.jpg`)).status).toBe(404);
    const twoDaysAgo = (Date.now() - 2 * 24 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(file, twoDaysAgo, twoDaysAgo);
    expect((await request(`${WEB_PICTURE_URL_PREFIX}/${KEY}/picture.jpg`)).status).toBe(200);
    expect(Date.now() - fs.statSync(file).mtimeMs).toBeLessThan(60_000);
  });

  it("reads without sign-in, as every avatar does, and writes nothing", async () => {
    const post = await request(`${WEB_PICTURE_URL_PREFIX}/${KEY}/picture.jpg`, "POST");
    expect(post.status).not.toBe(200);
    expect(post.body.includes(PHOTO)).toBe(false);
  });
});

describe("what it never serves", () => {
  const refused = [
    ["another extension than the kept one", `${WEB_PICTURE_URL_PREFIX}/${KEY}/picture.png`],
    ["an unknown key", `${WEB_PICTURE_URL_PREFIX}/${"9".repeat(32)}/picture.jpg`],
    ["an upper-case key", `${WEB_PICTURE_URL_PREFIX}/${KEY.toUpperCase()}/picture.jpg`],
    ["a short key", `${WEB_PICTURE_URL_PREFIX}/${KEY.slice(1)}/picture.jpg`],
    ["the key without a name", `${WEB_PICTURE_URL_PREFIX}/${KEY}.jpg`],
    ["the folder's secret", `${WEB_PICTURE_URL_PREFIX}/.key`],
    ["the secret under a key", `${WEB_PICTURE_URL_PREFIX}/${KEY}/.key`],
    ["a half-written file", `${WEB_PICTURE_URL_PREFIX}/${KEY}/picture.jpg.0a1b2c.tmp`],
    ["an SVG", `${WEB_PICTURE_URL_PREFIX}/${KEY}/picture.svg`],
    ["a step out", `${WEB_PICTURE_URL_PREFIX}/${KEY}/../../../cache/web-pictures/.key`],
    ["an encoded step out", `${WEB_PICTURE_URL_PREFIX}/${KEY}%2F..%2F.key/picture.jpg`],
    ["an encoded dot name", `${WEB_PICTURE_URL_PREFIX}/${KEY}/%2e%2e.jpg`],
    ["a name with capitals", `${WEB_PICTURE_URL_PREFIX}/${KEY}/Picture.jpg`],
    ["a name with an underscore", `${WEB_PICTURE_URL_PREFIX}/${KEY}/my_picture.jpg`],
    ["a third segment", `${WEB_PICTURE_URL_PREFIX}/${KEY}/a/picture.jpg`],
    ["a name past the cap", `${WEB_PICTURE_URL_PREFIX}/${KEY}/${"a".repeat(49)}.jpg`],
  ] as const;

  it.each(refused)("refuses %s", async (_label, rawPath) => {
    const answer = await request(rawPath);
    expect(answer.status).toBe(404);
    expect(answer.body.toString()).not.toContain("a".repeat(64));
    expect(answer.body.includes(PHOTO)).toBe(false);
  });

  it("does not follow a link out of the folder, or open a folder", async () => {
    const outside = path.join(stateDir, "outside-secret.jpg");
    fs.writeFileSync(outside, PHOTO);
    const linked = "1".repeat(32);
    fs.symlinkSync(outside, path.join(dir, `${linked}.jpg`));
    fs.mkdirSync(path.join(dir, `${"2".repeat(32)}.jpg`));
    expect((await request(`${WEB_PICTURE_URL_PREFIX}/${linked}/picture.jpg`)).status).toBe(404);
    expect((await request(`${WEB_PICTURE_URL_PREFIX}/${"2".repeat(32)}/picture.jpg`)).status).toBe(404);
  });

  it("leaves the face of an agent named web to the agent route", async () => {
    for (const rawPath of [WEB_PICTURE_URL_PREFIX, `${WEB_PICTURE_URL_PREFIX}/`]) {
      const answer = await request(rawPath);
      expect(answer.body.toString()).not.toBe("picture not found");
    }
  });
});

describe("parseWebPicturePath", () => {
  it("reads the key and extension, and only from a well-formed path", () => {
    expect(parseWebPicturePath(`${WEB_PICTURE_URL_PREFIX}/${KEY}/sony-wh-ch720n.webp?x=1`)).toEqual({
      key: KEY,
      ext: "webp",
    });
    expect(parseWebPicturePath(`${WEB_PICTURE_URL_PREFIX}/${KEY}/.jpg`)).toBeNull();
    expect(parseWebPicturePath(`/__avatars__/shared/${KEY}`)).toBeNull();
    expect(parseWebPicturePath(undefined)).toBeNull();
  });
});
