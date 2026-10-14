import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearAgentAvatarImageCacheForTests } from "../../agents/avatar-http-image.js";
import { GENERATED_AVATAR_VERSION } from "../../agents/generated-avatar.js";
import { resolveAvatarPoolDir } from "../../canon/avatar-assets.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveAgentOutboundIdentity } from "../../infra/outbound/identity.js";
import { listAgentsForGateway } from "../session-utils.js";
import { createAgentAvatarHttpHandler, createAvatarPoolHttpHandler } from "./routes.js";

/**
 * #659. `/__avatars__/<agentId>` served `Cache-Control: public, max-age=300`
 * with no validator, while the URL that reaches it is already fingerprinted:
 * `session-utils` stamps `?v=<avatar mtime, base 36>` on it. So the content at a
 * given URL never changes, yet every browser refetched the whole body (36 KB on
 * the reported tenant) five minutes after the last view, with no way to
 * revalidate.
 *
 * These pins drive the REAL handlers -- the same functions the registrar
 * installs -- over a real avatar file, with nothing between doubled but the
 * response object. The headline case takes its URL from `listAgentsForGateway`
 * rather than composing one, because the fingerprint is a wire contract between
 * two modules and a hand-written URL would only prove the route agrees with the
 * test.
 */

/** A 2x2 24-bit BMP, a format this build's decoder cannot read but a browser shows. */
function sampleBmp(): Buffer {
  const row = 8;
  const size = 54 + row * 2;
  const b = Buffer.alloc(size, 0x80);
  b.write("BM", 0, "latin1");
  b.writeUInt32LE(size, 2);
  b.writeUInt32LE(0, 6);
  b.writeUInt32LE(54, 10);
  b.writeUInt32LE(40, 14);
  b.writeInt32LE(2, 18);
  b.writeInt32LE(2, 22);
  b.writeUInt16LE(1, 26);
  b.writeUInt16LE(24, 28);
  b.writeUInt32LE(0, 30);
  b.writeUInt32LE(row * 2, 34);
  return b;
}

/** An ICO holding one PNG image, as favicon-style avatars are. */
async function sampleIco(): Promise<Buffer> {
  const sharp = (await import("sharp")).default;
  const png = await sharp({ create: { width: 8, height: 8, channels: 4, background: "#16a34a" } })
    .png()
    .toBuffer();
  const header = Buffer.alloc(22);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  header[6] = 8;
  header[7] = 8;
  header.writeUInt16LE(1, 10);
  header.writeUInt16LE(32, 12);
  header.writeUInt32LE(png.length, 14);
  header.writeUInt32LE(22, 18);
  return Buffer.concat([header, png]);
}

/** A real (tiny) WebP: the route serves what decodes re-encoded as PNG. */
async function sampleWebp(colour = { r: 200, g: 10, b: 10 }): Promise<Buffer> {
  const sharp = (await import("sharp")).default;
  return await sharp({ create: { width: 8, height: 8, channels: 3, background: colour } })
    .webp()
    .toBuffer();
}

let stateDir = "";
let workspaceDir = "";
let avatarPath = "";

function makeHandler() {
  return createAgentAvatarHttpHandler({ stateDir, logger: { warn: () => {} } });
}

type Recorded = {
  status: number;
  headers: Record<string, string>;
  body?: Buffer | string;
  ended: boolean;
};

function createResponseRecorder(): { recorded: Recorded; res: any } {
  const recorded: Recorded = { status: 0, headers: {}, ended: false };
  const res = {
    writeHead(status: number, headers?: Record<string, unknown>) {
      recorded.status = status;
      recorded.headers = {};
      for (const [key, value] of Object.entries(headers ?? {})) {
        recorded.headers[key.toLowerCase()] = String(value);
      }
      return res;
    },
    end(body?: Buffer | string) {
      recorded.body = body;
      recorded.ended = true;
      return res;
    },
  };
  return { recorded, res };
}

async function serve(
  url: string,
  headers: Record<string, string> = {},
  routeHandler = makeHandler(),
): Promise<Recorded> {
  const { recorded, res } = createResponseRecorder();
  await routeHandler({ url, method: "GET", headers }, res);
  return recorded;
}

function bodyLength(recorded: Recorded): number {
  if (recorded.body === undefined) {
    return 0;
  }
  return typeof recorded.body === "string" ? Buffer.byteLength(recorded.body) : recorded.body.length;
}

/** The URL the runtime actually advertises for this agent, fingerprint and all. */
function advertisedAvatarUrl(): string {
  const cfg = {
    session: { mainKey: "main" },
    // `identity.avatar` is what makes listAgentsForGateway advertise a URL at
    // all (session-utils only builds one for a configured avatar filename).
    agents: {
      list: [{ id: "main", default: true, workspace: workspaceDir, identity: { avatar: "avatar.webp" } }],
    },
  } as PlayerOneConfig;
  const url = listAgentsForGateway(cfg).agents[0]?.identity?.avatarUrl;
  if (typeof url !== "string") {
    throw new Error("no avatarUrl advertised for the fixture agent");
  }
  return url;
}

beforeEach(async () => {
  clearAgentAvatarImageCacheForTests();
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-avatar-cache-"));
  workspaceDir = path.join(stateDir, "workspaces", "main");
  await fs.mkdir(workspaceDir, { recursive: true });
  avatarPath = path.join(workspaceDir, "avatar.webp");
  await fs.writeFile(avatarPath, await sampleWebp());
  await fs.mkdir(path.join(stateDir, "agents", "main"), { recursive: true });
  await fs.writeFile(
    path.join(stateDir, "agents", "main", "agent.json"),
    JSON.stringify({ agent: { id: "main", workspace: workspaceDir } }),
    "utf8",
  );
});

afterEach(async () => {
  clearAgentAvatarImageCacheForTests();
  if (stateDir) {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

describe("/__avatars__ cache policy (#659)", () => {
  it("PIN: the advertised fingerprinted URL is served immutably", async () => {
    const advertised = advertisedAvatarUrl();
    // Control on the fixture: the URL really does carry a fingerprint, so the
    // assertion below is about a matching v and not about an absent one.
    expect(advertised).toMatch(/^\/__avatars__\/main\?v=.+$/);

    const recorded = await serve(advertised);

    expect(recorded.status).toBe(200);
    expect(recorded.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(bodyLength(recorded)).toBeGreaterThan(0);
  });

  it("PIN: a request with no fingerprint keeps a short max-age but gains validators", async () => {
    const recorded = await serve("/__avatars__/main");

    expect(recorded.status).toBe(200);
    expect(recorded.headers["cache-control"]).toBe("public, max-age=300");
    expect(recorded.headers["etag"]).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/);
    expect(recorded.headers["last-modified"]).toBeTruthy();
  });

  it("PIN: a stale fingerprint is revalidatable, not immutable", async () => {
    const recorded = await serve("/__avatars__/main?v=staleversion");

    expect(recorded.status).toBe(200);
    expect(recorded.headers["cache-control"]).toBe("public, max-age=300");
    expect(recorded.headers["etag"]).toBeTruthy();
  });

  it("PIN: If-None-Match on the served ETag answers 304 with no body", async () => {
    const first = await serve("/__avatars__/main");
    const etag = first.headers["etag"];
    // Control: the 200 really did carry a body, so the 304 below saves one.
    expect(bodyLength(first)).toBeGreaterThan(0);

    const revalidated = await serve("/__avatars__/main", { "if-none-match": etag });

    expect(revalidated.status).toBe(304);
    expect(bodyLength(revalidated)).toBe(0);
    expect(revalidated.headers["content-length"]).toBeUndefined();
  });

  it("PIN: If-Modified-Since at the served Last-Modified answers 304", async () => {
    const first = await serve("/__avatars__/main");

    const revalidated = await serve("/__avatars__/main", {
      "if-modified-since": first.headers["last-modified"],
    });

    expect(revalidated.status).toBe(304);
    expect(bodyLength(revalidated)).toBe(0);
  });

  it("CONTROL: a non-matching If-None-Match still gets the full body", async () => {
    const recorded = await serve("/__avatars__/main", { "if-none-match": '"deadbeef-1"' });

    expect(recorded.status).toBe(200);
    expect(bodyLength(recorded)).toBeGreaterThan(0);
  });

  it("PIN: rewriting the avatar retires the old fingerprint's immutable answer", async () => {
    const before = advertisedAvatarUrl();
    // A later mtime is what avatar_set produces; force one rather than sleeping.
    const future = new Date(Date.now() + 60_000);
    await fs.utimes(avatarPath, future, future);
    clearAgentAvatarImageCacheForTests();

    const after = advertisedAvatarUrl();
    expect(after).not.toBe(before);
    // The stale URL must not be answered immutably, or a client would hold the
    // superseded face for a year.
    expect((await serve(before)).headers["cache-control"]).toBe("public, max-age=300");
    expect((await serve(after)).headers["cache-control"]).toBe("public, max-age=31536000, immutable");
  });

  it("CONTROL: an unknown agent still 404s", async () => {
    const recorded = await serve("/__avatars__/no-such-agent-here");

    expect(recorded.status).toBe(404);
    expect(recorded.headers["cache-control"]).toBeUndefined();
  });
});

/**
 * The route is public: Slack fetches an agent's face from it as `icon_url`
 * (#904), and anyone can ask it for anything. Only an agent's own avatar
 * image ever comes back.
 */
describe("/__avatars__ against hostile requests", () => {
  const PRIVATE_BYTES = "not-for-anyone-outside";

  it("refuses an id that is not an agent id, so an encoded ../ reaches no folder", async () => {
    // An agent can write in its own workspace; a planted agent.json there
    // named the whole state dir as its workspace and a secret as its avatar.
    await fs.mkdir(path.join(stateDir, "workspace-evil"), { recursive: true });
    await fs.writeFile(
      path.join(stateDir, "workspace-evil", "agent.json"),
      JSON.stringify({ agent: { id: "evil", workspace: stateDir, identity: { avatar: "secret.json" } } }),
      "utf8",
    );
    await fs.writeFile(path.join(stateDir, "secret.json"), PRIVATE_BYTES, "utf8");

    for (const id of [
      "%2E%2E%2Fworkspace-evil",
      "..%2Fworkspace-evil",
      "%2e%2e%5Cworkspace-evil",
      "main%2F..%2F..%2Fsecret.json",
    ]) {
      const recorded = await serve(`/__avatars__/${id}`);
      expect(recorded.status, id).toBe(400);
      expect(String(recorded.body ?? ""), id).not.toContain(PRIVATE_BYTES);
    }
  });

  it("never sends a file that is not an image, even one an agent names as its avatar", async () => {
    await fs.writeFile(path.join(workspaceDir, "notes.txt"), PRIVATE_BYTES, "utf8");
    await fs.writeFile(
      path.join(stateDir, "agents", "main", "agent.json"),
      JSON.stringify({ agent: { id: "main", workspace: workspaceDir, identity: { avatar: "notes.txt" } } }),
      "utf8",
    );

    const recorded = await serve("/__avatars__/main");

    expect(String(recorded.body ?? "")).not.toContain(PRIVATE_BYTES);
  });

  it("serves the URL Slack is given as icon_url, without sign-in, as that agent's avatar", async () => {
    const previous = process.env.PLAYER_ONE_PUBLIC_URL;
    process.env.PLAYER_ONE_PUBLIC_URL = "https://mai.example";
    try {
      const cfg = {
        agents: { list: [{ id: "main", default: true, workspace: workspaceDir, identity: { avatar: "avatar.webp" } }] },
      } as PlayerOneConfig;
      const iconUrl = resolveAgentOutboundIdentity(cfg, "main")?.avatarUrl;
      expect(iconUrl).toMatch(/^https:\/\/mai\.example\/__avatars__\/main\?v=/);

      const url = new URL(iconUrl ?? "");
      const recorded = await serve(`${url.pathname}${url.search}`);

      expect(recorded.status).toBe(200);
      expect(recorded.headers["content-type"]).toBe("image/png");
      expect(bodyLength(recorded)).toBeGreaterThan(0);
      expect(recorded.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    } finally {
      if (previous === undefined) {
        delete process.env.PLAYER_ONE_PUBLIC_URL;
      } else {
        process.env.PLAYER_ONE_PUBLIC_URL = previous;
      }
    }
  });

  it("never sends a file's own bytes: a hard-linked or copied non-image is no avatar", async () => {
    const outside = path.join(stateDir, "private.txt");
    await fs.writeFile(outside, PRIVATE_BYTES, "utf8");
    await fs.rm(avatarPath);
    await fs.link(outside, avatarPath);

    const linked = await serve("/__avatars__/main");
    expect(linked.status).toBe(404);
    expect(String(linked.body ?? "")).not.toContain(PRIVATE_BYTES);

    await fs.rm(avatarPath);
    await fs.writeFile(avatarPath, PRIVATE_BYTES, "utf8");
    clearAgentAvatarImageCacheForTests();
    const copied = await serve("/__avatars__/main");
    expect(copied.status).toBe(404);
    expect(String(copied.body ?? "")).not.toContain(PRIVATE_BYTES);
  });

  it.skipIf(process.platform === "win32")("refuses a named pipe at the avatar path at once", async () => {
    await fs.rm(avatarPath);
    execFileSync("mkfifo", [avatarPath]);

    const answer = await Promise.race([
      serve("/__avatars__/main"),
      new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 2000)),
    ]);

    expect(answer).not.toBe("hung");
    expect((answer as Recorded).status).toBe(404);
  });

  it("refuses an avatar that is a link to a file outside the workspace", async () => {
    const outside = path.join(stateDir, "elsewhere.webp");
    await fs.writeFile(outside, await sampleWebp());
    await fs.rm(avatarPath);
    await fs.symlink(outside, avatarPath);

    expect((await serve("/__avatars__/main")).status).toBe(400);
  });

  it("answers malformed encoding and an id with surrounding space as a bad request", async () => {
    expect((await serve("/__avatars__/%E0%A4%A")).status).toBe(400);
    expect((await serve("/__avatars__/%20main")).status).toBe(400);
    expect((await serve("/__avatars__/main%20")).status).toBe(400);
  });

  it("answers nothing below an agent's avatar", async () => {
    expect((await serve("/__avatars__/main/agent.json")).status).toBe(404);
  });
});

/**
 * What `avatar_set` leaves in a workspace (a pool image, a downloaded picture,
 * an SVG) still shows: every avatar is served re-encoded as PNG.
 */
describe("/__avatars__ re-encodes every avatar it serves", () => {
  it("serves a pool avatar as a PNG", async () => {
    const pool = (await fs.readdir(resolveAvatarPoolDir())).find((name) => name.endsWith(".webp"));
    expect(pool).toBeTruthy();
    await fs.copyFile(path.join(resolveAvatarPoolDir(), pool ?? ""), avatarPath);

    const recorded = await serve("/__avatars__/main");

    expect(recorded.status).toBe(200);
    expect(recorded.headers["content-type"]).toBe("image/png");
    expect((recorded.body as Buffer).subarray(1, 4).toString("ascii")).toBe("PNG");
  });

  // avatar_set saves the bytes of whatever image it is given under
  // avatar.webp. A format this build cannot decode keeps showing: its own
  // bytes, under the type its magic bytes name.
  it("serves a BMP or ICO avatar as itself, typed by its bytes", async () => {
    for (const [bytes, type] of [
      [sampleBmp(), "image/bmp"],
      [await sampleIco(), "image/x-icon"],
    ] as const) {
      await fs.writeFile(avatarPath, bytes);
      clearAgentAvatarImageCacheForTests();

      const recorded = await serve("/__avatars__/main");

      expect(recorded.status, type).toBe(200);
      expect(recorded.headers["content-type"], type).toBe(type);
      expect(recorded.headers["x-content-type-options"], type).toBe("nosniff");
      expect(Buffer.compare(recorded.body as Buffer, bytes), type).toBe(0);
    }
  });

  it("still answers 404 for a text file named like a picture", async () => {
    await fs.rm(avatarPath);
    await fs.writeFile(path.join(workspaceDir, "avatar.png"), "just some text", "utf8");
    await fs.writeFile(
      path.join(stateDir, "agents", "main", "agent.json"),
      JSON.stringify({ agent: { id: "main", workspace: workspaceDir, identity: { avatar: "avatar.png" } } }),
      "utf8",
    );

    expect((await serve("/__avatars__/main")).status).toBe(404);
  });

  it("serves an SVG avatar as a PNG, never as SVG", async () => {
    await fs.writeFile(
      path.join(workspaceDir, "face.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#4f46e5"/></svg>',
      "utf8",
    );
    await fs.writeFile(
      path.join(stateDir, "agents", "main", "agent.json"),
      JSON.stringify({ agent: { id: "main", workspace: workspaceDir, identity: { avatar: "face.svg" } } }),
      "utf8",
    );

    const recorded = await serve("/__avatars__/main");

    expect(recorded.status).toBe(200);
    expect(recorded.headers["content-type"]).toBe("image/png");
    expect(String(recorded.body)).not.toContain("<svg");
  });
});

/**
 * The generated face for an agent nobody has a picture of, rendered here so no
 * browser asks a third party for it (`agents/generated-avatar.ts`).
 */
describe("/__avatars__/generated/<seed>", () => {
  const generated = (seed: string, version = GENERATED_AVATAR_VERSION) =>
    `/__avatars__/generated/${encodeURIComponent(seed)}?v=${version}`;

  it("serves a static SVG for the seed, immutable at the current version, locked down", async () => {
    const served = await serve(generated("planner"));
    expect(served.status).toBe(200);
    expect(served.headers["content-type"]).toBe("image/svg+xml; charset=utf-8");
    expect(served.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(served.headers["content-security-policy"]).toBe("default-src 'none'");
    expect(served.headers["x-content-type-options"]).toBe("nosniff");
    const svg = String(served.body);
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).not.toMatch(/<script|<image\b|<foreignObject|\son[a-z]+=|href="https?:/i);
    expect(Number(served.headers["content-length"])).toBe(bodyLength(served));
  });

  it("is one face per seed, and another for another seed", async () => {
    const a = String((await serve(generated("planner"))).body);
    expect(String((await serve(generated("planner"))).body)).toBe(a);
    expect(String((await serve(generated("writer"))).body)).not.toBe(a);
    // A seed with spaces and a colon, as a contact-scoped one is.
    expect((await serve(generated("contact:contact_01 Speaker"))).status).toBe(200);
  });

  it("answers another version, but does not promise it", async () => {
    const served = await serve(generated("planner", "personas-9.0.0"));
    expect(served.status).toBe(200);
    expect(served.headers["cache-control"]).not.toContain("immutable");
    expect((await serve("/__avatars__/generated/planner")).headers["cache-control"]).not.toContain("immutable");
  });

  it("refuses a seed that is empty, too long, nested or holds control characters", async () => {
    for (const url of [
      "/__avatars__/generated/",
      `/__avatars__/generated/${"a".repeat(300)}`,
      "/__avatars__/generated/a/b",
      "/__avatars__/generated/bad%0Aseed",
      "/__avatars__/generated/%E0%A4%A",
    ]) {
      expect((await serve(url)).status, url).toBe(400);
    }
  });

  it("is not mistaken for an agent called generated", async () => {
    expect((await serve("/__avatars__/generated")).status).toBe(404);
  });
});

describe("/__avatar-pool__ cache policy (#659)", () => {
  it("PIN: a pool image keeps its day-long max-age and gains validators", async () => {
    const entries = await fs.readdir(resolveAvatarPoolDir());
    const slug = entries.find((name) => name.endsWith(".webp"))?.replace(/\.webp$/, "");
    // Control: the bundled pool is really there, so a green run below cannot be
    // an empty fixture answering trivially.
    expect(slug).toBeTruthy();

    const poolHandler = createAvatarPoolHttpHandler({ logger: { warn: () => {} } });
    const first = await serve(`/__avatar-pool__/${slug}`, {}, poolHandler);

    expect(first.status).toBe(200);
    expect(first.headers["cache-control"]).toBe("public, max-age=86400");
    expect(first.headers["etag"]).toBeTruthy();
    expect(bodyLength(first)).toBeGreaterThan(0);

    const revalidated = await serve(
      `/__avatar-pool__/${slug}`,
      { "if-none-match": first.headers["etag"] },
      poolHandler,
    );
    expect(revalidated.status).toBe(304);
    expect(bodyLength(revalidated)).toBe(0);
  });
});
