import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useAgentCardStoreForTests } from "../../../test/helpers/agent-cards.js";
import { a2aSharedAvatarPath, findA2aSharedAvatar, writeA2aSharedAvatar } from "../../a2a/profile/avatar-store.js";
import { encodeA2aSharedPicture } from "../../a2a/profile/picture-encode.js";
import { serveAgentAvatarToOutside } from "../../agents/avatar-outside.js";
import { GENERATED_AVATAR_VERSION } from "../../agents/generated-avatar.js";
import { resolveAgentAvatar } from "../../agents/identity-avatar.js";
import { resolveAvatarPoolDir } from "../../canon/avatar-assets.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { readAgentCardName } from "../../flowdown/runtime/agent-card-names.js";
import { setAgentCardPicture } from "../../flowdown/runtime/agent-card-picture.js";
import { ensureAgentCard } from "../../flowdown/runtime/agent-card.js";
import { contactAvatarKey } from "../../flowdown/runtime/contact-avatar-key.js";
import { createContact } from "../../flowdown/runtime/contacts.js";
import { resolveAgentOutboundIdentity } from "../../infra/outbound/identity.js";
import { getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { handleControlUiAvatarRequest } from "../control-ui.js";
import { listAgentsForGateway } from "../session-utils.js";
import { createAgentAvatarHttpHandler, createAvatarPoolHttpHandler } from "./routes.js";

/**
 * `/__avatars__/<agentId>` serves the agent's picture: the file under its
 * contact card's own key in the shared store (operator ruling, 2026-10-27),
 * and nothing in the agent's workspace. The roster advertises the card's own
 * path (`/__avatars__/shared/<key>?v=...`); Slack's `icon_url` and the A2A
 * share route use the agent route. Both answer under the one cache contract
 * (#659): a URL whose `v` matches the file is immutable, anything else is short
 * lived and revalidatable.
 *
 * These pins drive the REAL handlers -- the same functions the registrar
 * installs -- over a real store, with nothing between doubled but the response
 * object. The headline case takes its URL from `listAgentsForGateway` rather
 * than composing one, because the fingerprint is a wire contract between two
 * modules and a hand-written URL would only prove the route agrees with the
 * test.
 */

/** A real (tiny) WebP. */
async function sampleWebp(colour = { r: 200, g: 10, b: 10 }): Promise<Buffer> {
  const sharp = (await import("sharp")).default;
  return await sharp({ create: { width: 8, height: 8, channels: 3, background: colour } })
    .webp()
    .toBuffer();
}

useAgentCardStoreForTests();

let stateDir = "";
let previousStateDir: string | undefined;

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

const MAIN_CONFIG = {
  session: { mainKey: "main" },
  agents: { list: [{ id: "main", default: true }] },
} as PlayerOneConfig;

/** The URL the runtime actually advertises for this agent, fingerprint and all. */
function advertisedAvatarUrl(): string {
  const url = listAgentsForGateway(MAIN_CONFIG).agents[0]?.identity?.avatarUrl;
  if (typeof url !== "string") {
    throw new Error("no avatarUrl advertised for the fixture agent");
  }
  return url;
}

async function giveMainAPicture(colour?: { r: number; g: number; b: number }): Promise<void> {
  const result = await setAgentCardPicture({ agentId: "main", bytes: await sampleWebp(colour), source: "platform" });
  if (!result.ok) {
    throw new Error(`fixture picture refused: ${result.error}`);
  }
}

beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-avatar-cache-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  ensureAgentCard({ agentId: "main", name: "Tester" });
  await giveMainAPicture();
});

afterEach(async () => {
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  if (stateDir) {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});

describe("/__avatars__ cache policy (#659)", () => {
  it("PIN: the advertised fingerprinted URL, the card's own path, is served immutably", async () => {
    const advertised = advertisedAvatarUrl();
    // Control on the fixture: the URL really does carry a fingerprint, so the
    // assertion below is about a matching v and not about an absent one.
    expect(advertised).toMatch(/^\/__avatars__\/shared\/contact-[0-9a-f]{40}\?v=.+$/);

    const recorded = await serve(advertised);

    expect(recorded.status).toBe(200);
    // The kept file itself: full-size WebP (`agents/avatar-sizes.ts`).
    expect(recorded.headers["content-type"]).toBe("image/webp");
    expect(recorded.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(bodyLength(recorded)).toBeGreaterThan(0);
  });

  it("PIN: the agent route with no fingerprint keeps a short max-age but gains validators", async () => {
    const recorded = await serve("/__avatars__/main");

    expect(recorded.status).toBe(200);
    expect(recorded.headers["content-type"]).toBe("image/png");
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

  it("PIN: a new picture retires the old fingerprint's immutable answer", async () => {
    const before = advertisedAvatarUrl();
    // The store's stamp has a millisecond's grain: make sure the next write is later.
    await new Promise((resolve) => setTimeout(resolve, 15));
    await giveMainAPicture({ r: 10, g: 200, b: 10 });

    const after = advertisedAvatarUrl();
    expect(after).not.toBe(before);
    // The stale URL must not be answered immutably, or a client would hold the
    // superseded face for a year.
    expect((await serve(before)).headers["cache-control"]).toBe("public, max-age=300");
    expect((await serve(after)).headers["cache-control"]).toBe("public, max-age=31536000, immutable");
  });

  it("CONTROL: an unknown agent, or one with no picture, 404s", async () => {
    expect((await serve("/__avatars__/no-such-agent-here")).status).toBe(404);
    ensureAgentCard({ agentId: "helper", name: "Helen" });
    const recorded = await serve("/__avatars__/helper");
    expect(recorded.status).toBe(404);
    expect(recorded.headers["cache-control"]).toBeUndefined();
  });
});

/** The long edge of an image's bytes, decoded. */
async function longEdgeOf(body: Buffer | string | undefined): Promise<number> {
  const sharp = (await import("sharp")).default;
  const meta = await sharp(body as Buffer).metadata();
  return Math.max(meta.width ?? 0, meta.height ?? 0);
}

/**
 * A picture is kept at full size for the Agents page, which draws the card's
 * own path (`/__avatars__/shared/<key>`), while what asks at
 * `/__avatars__/<agentId>` is a peer or Slack, who were always sent a 250 px
 * PNG and still are (`agents/avatar-sizes.ts`): a peer fetches under a 512 KB
 * cap, and Slack's `icon_url` takes a PNG.
 */
describe("/__avatars__ at full size", () => {
  async function giveMainABigPicture(): Promise<void> {
    const sharp = (await import("sharp")).default;
    const big = await sharp({ create: { width: 2000, height: 1500, channels: 3, background: "#4f46e5" } })
      .png()
      .toBuffer();
    const placed = await setAgentCardPicture({ agentId: "main", bytes: big, source: "platform" });
    if (!placed.ok) {
      throw new Error(`fixture picture refused: ${placed.error}`);
    }
  }

  it("serves the card's own path at 1024 px, as the Agents page draws it", async () => {
    await giveMainABigPicture();

    const recorded = await serve(advertisedAvatarUrl());

    expect(recorded.headers["content-type"]).toBe("image/webp");
    expect(await longEdgeOf(recorded.body)).toBe(1024);
  });

  it("answers the agent route at 250 px as a PNG, whatever size the kept picture is", async () => {
    await giveMainABigPicture();

    const recorded = await serve("/__avatars__/main");

    expect(recorded.status).toBe(200);
    expect(recorded.headers["content-type"]).toBe("image/png");
    expect(recorded.headers["x-content-type-options"]).toBe("nosniff");
    expect(await longEdgeOf(recorded.body)).toBe(250);
    expect(recorded.headers["content-length"]).toBe(String(bodyLength(recorded)));
  });

  it("sends Slack's icon_url a PNG too, from the kept full-size file", async () => {
    await giveMainABigPicture();
    const previous = process.env.PLAYER_ONE_PUBLIC_URL;
    process.env.PLAYER_ONE_PUBLIC_URL = "https://mai.example";
    try {
      const url = new URL(resolveAgentOutboundIdentity(MAIN_CONFIG, "main")?.avatarUrl ?? "");

      const recorded = await serve(`${url.pathname}${url.search}`);

      expect(recorded.headers["content-type"]).toBe("image/png");
      expect(await longEdgeOf(recorded.body)).toBe(250);
    } finally {
      if (previous === undefined) {
        delete process.env.PLAYER_ONE_PUBLIC_URL;
      } else {
        process.env.PLAYER_ONE_PUBLIC_URL = previous;
      }
    }
  });

  it("revalidates the agent route's derivative on the kept file's validators", async () => {
    await giveMainABigPicture();
    const first = await serve("/__avatars__/main");

    const again = await serve("/__avatars__/main", { "if-none-match": first.headers["etag"] });

    expect(again.status).toBe(304);
    expect(bodyLength(again)).toBe(0);
  });

  it("sends no bytes from a file under the card's key that is not a picture, on the agent route", async () => {
    await giveMainABigPicture();
    const kept = findA2aSharedAvatar(contactAvatarKey(readAgentCardName("main")?.contactId ?? ""));
    expect(kept, "the fixture picture was not kept").toBeTruthy();
    // As a hand edit, a bad restore or a swapped file could leave it.
    await fs.writeFile(kept!.filePath, "#!/bin/sh\necho not-for-anyone-outside\n");

    const outside = await serve("/__avatars__/main");

    // The agent route decodes before it sends, so a non-picture is no avatar.
    expect(outside.status).toBe(404);
    expect(String(outside.body ?? "")).not.toContain("not-for-anyone-outside");
  });
});

/**
 * The Control UI's own avatar route, `/avatar/<agentId>`, is read without sign-in
 * too (its public bootstrap advertises `/avatar/main`), and used to send the kept
 * file as it was. It now goes through the same guard as `/__avatars__/<agentId>`
 * (`agents/avatar-outside.ts`), wired as the gateway wires it
 * (`gateway/server-http.ts`), over the real card store (security review of
 * 94f637b130, M2).
 */
describe("/avatar/<agentId>, the Control UI's, at full size", () => {
  async function serveControlUi(url: string, method: "GET" | "HEAD" = "GET") {
    const { recorded, res } = createResponseRecorder();
    // The Control UI's security headers are set on the response before it is answered.
    res.setHeader = () => res;
    const handled = await handleControlUiAvatarRequest({ url, method, headers: {} } as never, res, {
      resolveAvatar: (agentId) => resolveAgentAvatar(agentId),
      serveLocalAvatar: serveAgentAvatarToOutside,
    });
    // The Control UI answers its own 404 and its JSON through `statusCode`, the picture guard through `writeHead`.
    return { recorded, handled, status: recorded.status || (res as { statusCode?: number }).statusCode };
  }

  async function giveMainABigPicture(): Promise<void> {
    const sharp = (await import("sharp")).default;
    const big = await sharp({ create: { width: 2000, height: 1500, channels: 3, background: "#4f46e5" } })
      .png()
      .toBuffer();
    const placed = await setAgentCardPicture({ agentId: "main", bytes: big, source: "platform" });
    if (!placed.ok) {
      throw new Error(`fixture picture refused: ${placed.error}`);
    }
  }

  function keptFile() {
    const kept = findA2aSharedAvatar(contactAvatarKey(readAgentCardName("main")?.contactId ?? ""));
    if (!kept) {
      throw new Error("the fixture picture was not kept");
    }
    return kept;
  }

  it("answers with the 250 px PNG derivative, never the kept full-size file", async () => {
    await giveMainABigPicture();
    expect(await longEdgeOf((await fs.readFile(keptFile().filePath)) as Buffer)).toBe(1024);

    const { recorded, handled, status } = await serveControlUi("/avatar/main");

    expect(handled).toBe(true);
    expect(status).toBe(200);
    expect(recorded.headers["content-type"]).toBe("image/png");
    expect(recorded.headers["x-content-type-options"]).toBe("nosniff");
    expect(await longEdgeOf(recorded.body)).toBe(250);
  });

  it("answers HEAD the same way, with no body", async () => {
    await giveMainABigPicture();

    const { recorded, status } = await serveControlUi("/avatar/main", "HEAD");

    expect(status).toBe(200);
    expect(recorded.headers["content-type"]).toBe("image/png");
    expect(bodyLength(recorded)).toBe(0);
  });

  it("sends no bytes from a kept file that is not a picture", async () => {
    await giveMainABigPicture();
    await fs.writeFile(keptFile().filePath, "#!/bin/sh\necho not-for-anyone-outside\n");

    const { recorded, status } = await serveControlUi("/avatar/main");

    expect(status).toBe(404);
    expect(String(recorded.body ?? "")).not.toContain("not-for-anyone-outside");
  });

  it("sends nothing through a link where the kept file should be, though it points at a real picture", async () => {
    await giveMainABigPicture();
    const kept = keptFile();
    const elsewhere = path.join(stateDir, "somebody-elses.webp");
    await fs.writeFile(elsewhere, await sampleWebp({ r: 9, g: 9, b: 9 }));
    await fs.rm(kept.filePath);
    await fs.symlink(elsewhere, kept.filePath);

    expect((await serveControlUi("/avatar/main")).status).toBe(404);
    // The agent route is the same guard.
    expect((await serve("/__avatars__/main")).status).toBe(404);
  });

  it("still answers the meta request, and no picture, itself", async () => {
    await giveMainABigPicture();

    const meta = await serveControlUi("/avatar/main?meta=1");
    expect(meta.status).toBe(200);
    expect(JSON.parse(String(meta.recorded.body))).toEqual({ avatarUrl: "/avatar/main" });

    ensureAgentCard({ agentId: "helper", name: "Helen" });
    expect((await serveControlUi("/avatar/helper")).status).toBe(404);
  });
});

/**
 * The route is public: Slack fetches an agent's face from it as `icon_url`
 * (#904), and anyone can ask it for anything. Only an agent's own picture, its
 * card's, ever comes back.
 */
describe("/__avatars__ against hostile requests", () => {
  const PRIVATE_BYTES = "not-for-anyone-outside";

  it("refuses an id that is not an agent id, so an encoded ../ reaches no lookup", async () => {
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

  it("never serves a workspace file, even a real image a registration names as the avatar", async () => {
    ensureAgentCard({ agentId: "helper", name: "Helen" });
    const helperWorkspace = path.join(stateDir, "workspaces", "helper");
    await fs.mkdir(helperWorkspace, { recursive: true });
    await fs.writeFile(path.join(helperWorkspace, "avatar.webp"), await sampleWebp());
    await fs.writeFile(path.join(helperWorkspace, "notes.txt"), PRIVATE_BYTES, "utf8");
    await fs.mkdir(path.join(stateDir, "agents", "helper"), { recursive: true });
    await fs.writeFile(
      path.join(stateDir, "agents", "helper", "agent.json"),
      JSON.stringify({ agent: { id: "helper", workspace: helperWorkspace, identity: { avatar: "notes.txt" } } }),
      "utf8",
    );

    const recorded = await serve("/__avatars__/helper");

    expect(recorded.status).toBe(404);
    expect(String(recorded.body ?? "")).not.toContain(PRIVATE_BYTES);
  });

  it("serves only an agent's own picture: a card pointed at another contact's picture serves nothing", async () => {
    const card = ensureAgentCard({ agentId: "helper", name: "Helen" });
    const other = createContact({ displayName: "Somebody", kind: "external" });
    const encoded = await encodeA2aSharedPicture(await sampleWebp({ r: 1, g: 2, b: 3 }));
    if (!encoded.ok) {
      throw new Error("fixture did not encode");
    }
    const key = contactAvatarKey(other.id);
    const stored = await writeA2aSharedAvatar({ key, ...encoded.picture });
    // Straight into the row, as a restored bundle or a hand edit could.
    getOrchestrationDb()
      .prepare("UPDATE contacts SET avatarRef = ?, avatarSource = 'operator' WHERE id = ?")
      .run(a2aSharedAvatarPath(key, stored?.modifiedMs ?? 0), card.id);

    expect((await serve("/__avatars__/helper")).status).toBe(404);
  });

  it("serves the URL Slack is given as icon_url, without sign-in, as that agent's picture", async () => {
    const previous = process.env.PLAYER_ONE_PUBLIC_URL;
    process.env.PLAYER_ONE_PUBLIC_URL = "https://mai.example";
    try {
      const iconUrl = resolveAgentOutboundIdentity(MAIN_CONFIG, "main")?.avatarUrl;
      expect(iconUrl).toMatch(/^https:\/\/mai\.example\/__avatars__\/main\?v=/);

      const url = new URL(iconUrl ?? "");
      const recorded = await serve(`${url.pathname}${url.search}`);

      expect(recorded.status).toBe(200);
      expect(recorded.headers["content-type"]).toBe("image/png");
      expect(recorded.headers["x-content-type-options"]).toBe("nosniff");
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
