/**
 * The share card, over a real socket, against the real store.
 *
 * The route owns its whole denial path -- it is registered `auth: "plugin"` and
 * a stranger holding a link is exactly who it answers -- so it is driven the
 * way `pairing-route.test.ts` drives its siblings: a real `node:http` server,
 * real requests, real rows, real files on disk.
 *
 * The property this file exists to hold is the one the operator's ruling rests
 * on: the card is safe to show to whoever holds the link, and an unknown or
 * rotated link learns nothing. Everything else here is in service of that.
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { useAgentCardStoreForTests } from "../../../test/helpers/agent-cards.js";
import { resolveAgentAvatarFile } from "../../agents/identity-avatar.js";
import { setAgentCardPicture } from "../../flowdown/runtime/agent-card-picture.js";
import { type A2aTestEnvironment, createA2aTestEnvironment } from "../a2a.test-helpers.js";
import { A2A_PAIRING_SCOPE } from "../pairing/authz.js";
import { unpublishLocalAgent } from "../pairing/publish.js";
import { a2aPictureVersionOfBytes } from "../profile/picture-version.js";
import { A2A_NEUTRAL_SHARE_NAME } from "../profile/share-profile.js";
import { ensureSelfA2aPeer } from "../service.js";
import { mintA2aShareToken } from "../share-token.js";
import {
  findA2aPublishedAgentByShareToken,
  getA2aPublishedAgent,
  upsertA2aPublishedAgent,
} from "../store/publications.js";
import { resetA2aPeerRateLimitsForTests } from "./peer-rate-limit.js";
import { a2aShareHttpHandler } from "./share-route.js";

/** The smallest real PNG: one transparent pixel. */
const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

let env: A2aTestEnvironment;
let server: http.Server;
let origin: string;

// The published agent's picture is its contact card's (`agents/identity-avatar.ts`).
useAgentCardStoreForTests();

/** Put `bytes` on the agent's card, as every picture writer does. */
async function giveAgentPicture(agentId: string, bytes: Buffer): Promise<void> {
  const placed = await setAgentCardPicture({ agentId, bytes, source: "operator" });
  if (!placed.ok) {
    throw new Error(`fixture picture refused: ${placed.error}`);
  }
}

/** The version of the picture the card holds now: its re-encoded bytes. */
function cardPictureVersion(agentId: string): string {
  return a2aPictureVersionOfBytes(fs.readFileSync(resolveAgentAvatarFile(agentId) ?? ""));
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    void a2aShareHttpHandler(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(404).end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("the share route server did not bind a port");
  }
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  // Module state, like the decoy table: a case that inherited a spent counter
  // would pass for the wrong reason.
  resetA2aPeerRateLimitsForTests();
  env = createA2aTestEnvironment("a2a-share-route-");
});

afterEach(() => {
  env.dispose();
});

type Fetched = { status: number; text: string; headers: Headers };

async function get(path: string): Promise<Fetched> {
  const response = await fetch(`${origin}${path}`);
  return { status: response.status, text: await response.text(), headers: response.headers };
}

/**
 * Publish an agent with a face on its contact card.
 *
 * The picture goes through the real writer onto the real card, so the route
 * resolves it exactly as it does in production rather than through anything
 * this file arranges. An SVG named in the workspace the old way is the face a
 * card never takes.
 */
async function publishWithFace(params: {
  hostAgentId: string;
  displayName?: string;
  description?: string;
  withPicture?: boolean;
  /** A face this route must refuse to serve, however the operator configured it. */
  withSvgFace?: boolean;
}): Promise<string> {
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("the test instance has no identity");
  }
  // The workspace is NAMED on the entry rather than left to the resolver's
  // default: a single-agent config makes that agent the default one, and the
  // default's workspace is the developer's real `~/.1p/workspace`. A test
  // that wrote a face there would be writing outside its own temp directory.
  const workspace = path.join(env.directory, `workspace-${params.hostAgentId}`);
  fs.mkdirSync(workspace, { recursive: true });
  if (params.withSvgFace) {
    fs.writeFileSync(path.join(workspace, "face.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    env.writeAgentsConfig([{ id: params.hostAgentId, workspace, identity: { avatar: "face.svg" } }]);
  } else if (params.withPicture) {
    env.writeAgentsConfig([{ id: params.hostAgentId, workspace }]);
    await giveAgentPicture(params.hostAgentId, ONE_PIXEL_PNG);
  } else {
    env.writeAgentsConfig([{ id: params.hostAgentId, workspace }]);
  }
  const token = mintA2aShareToken();
  await upsertA2aPublishedAgent({
    hostPeerId: self.peer.peerId,
    hostAgentId: params.hostAgentId,
    shareToken: token,
    ...(params.displayName === undefined ? {} : { displayName: params.displayName }),
    ...(params.description === undefined ? {} : { description: params.description }),
  });
  return token;
}

describe("a link whose agent was unpublished", () => {
  it("answers exactly as a link that never existed, card and picture alike", async () => {
    const token = await publishWithFace({ hostAgentId: "researcher", displayName: "Rae", withPicture: true });
    // The control: the link works before, or the refusal below proves nothing.
    expect(JSON.parse((await get(`/__a2a__/share/${token}`)).text)).toMatchObject({ displayName: "Rae" });
    const publicationId = findA2aPublishedAgentByShareToken(token)?.publicationId ?? "";

    const stopped = await unpublishLocalAgent({
      publicationId,
      caller: { kind: "human", role: "operator", scopes: [A2A_PAIRING_SCOPE] },
    });
    expect(stopped.ok).toBe(true);

    const unknown = mintA2aShareToken();
    const card = await get(`/__a2a__/share/${token}`);
    const never = await get(`/__a2a__/share/${unknown}`);
    expect(card.status).toBe(never.status);
    expect(card.text).toBe(never.text);
    expect(JSON.parse(card.text)).toMatchObject({ displayName: A2A_NEUTRAL_SHARE_NAME });
    const picture = await get(`/__a2a__/share/${token}/picture`);
    const noPicture = await get(`/__a2a__/share/${unknown}/picture`);
    expect(picture.status).toBe(noPicture.status);
    // AND NO OTHER LINK EITHER. Unpublishing used to rotate the token, which
    // refused the old link above and left a fresh one that worked.
    const current = getA2aPublishedAgent(publicationId)?.shareToken;
    if (current) {
      expect((await get(`/__a2a__/share/${current}`)).text, "a link still works after unpublishing").toBe(never.text);
    }
    expect(current).toBeUndefined();
  });
});

describe("GET /__a2a__/share/<token>", () => {
  it("shows the profile its operator authored", async () => {
    const token = await publishWithFace({
      hostAgentId: "researcher",
      displayName: "Rae",
      description: "Reads long documents and answers questions about them.",
      withPicture: true,
    });
    const reply = await get(`/__a2a__/share/${token}`);
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.text)).toEqual({
      v: 1,
      displayName: "Rae",
      description: "Reads long documents and answers questions about them.",
      picture: true,
      // Which picture it is, so a refresh that already holds it fetches nothing.
      pictureVersion: cardPictureVersion("researcher"),
    });
  });

  it("names a new picture version when the agent's picture changes, and none without a picture", async () => {
    const token = await publishWithFace({ hostAgentId: "researcher", displayName: "Rae", withPicture: true });
    const before = JSON.parse((await get(`/__a2a__/share/${token}`)).text) as { pictureVersion?: string };
    const sharp = (await import("sharp")).default;
    const changed = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#16a34a" } })
      .png()
      .toBuffer();
    await giveAgentPicture("researcher", changed);
    const after = JSON.parse((await get(`/__a2a__/share/${token}`)).text) as { pictureVersion?: string };
    expect(after.pictureVersion).toBe(cardPictureVersion("researcher"));
    expect(after.pictureVersion).not.toBe(before.pictureVersion);

    const bare = await publishWithFace({ hostAgentId: "nameless" });
    expect(JSON.parse((await get(`/__a2a__/share/${bare}`)).text)).not.toHaveProperty("pictureVersion");
  });

  it("says nothing about the agent behind it", async () => {
    // THE RULING'S OTHER HALF. A card is authored for the share; the agent's
    // own id, its model, its skills and the name its operator uses privately
    // are none of a link-holder's business, and the way to be sure is that the
    // body simply does not contain them.
    const token = await publishWithFace({ hostAgentId: "internal-research-bot", displayName: "Rae" });
    const reply = await get(`/__a2a__/share/${token}`);
    expect(reply.text).not.toContain("internal-research-bot");
    expect(Object.keys(JSON.parse(reply.text)).toSorted()).toEqual(["displayName", "picture", "v"]);
  });

  it("answers an unknown token exactly as it answers an empty profile", async () => {
    // THE MEASUREMENT THE WHOLE DESIGN RESTS ON, and it is a comparison rather
    // than a claim. Unpublishing rotates the token, so a link somebody was
    // given and that was later withdrawn arrives here as an unknown token; it
    // must be indistinguishable from a live link whose operator wrote no
    // profile, or the refusal itself tells a former holder they were cut off.
    const empty = await publishWithFace({ hostAgentId: "nameless" });
    const live = await get(`/__a2a__/share/${empty}`);
    const unknown = await get(`/__a2a__/share/${mintA2aShareToken()}`);
    const malformed = await get("/__a2a__/share/not-a-token-at-all");

    expect(live.status).toBe(200);
    expect(unknown.status).toBe(live.status);
    expect(malformed.status).toBe(live.status);
    // Byte for byte, not merely "same shape".
    expect(unknown.text).toBe(live.text);
    expect(malformed.text).toBe(live.text);
    expect(JSON.parse(live.text)).toEqual({ v: 1, displayName: A2A_NEUTRAL_SHARE_NAME, picture: false });
    // And the same headers a reader could otherwise diff.
    expect(unknown.headers.get("content-type")).toBe(live.headers.get("content-type"));
    expect(unknown.headers.get("content-length")).toBe(live.headers.get("content-length"));
  });

  it("answers the same unknown token the same way twice", async () => {
    // The second oracle the pairing decoy was taught: a stable answer for a
    // real thing and a fresh one for a decoy is a tell in two probes. This
    // reply has no minted values at all, so it is stable by construction --
    // asserted rather than assumed.
    const token = mintA2aShareToken();
    const first = await get(`/__a2a__/share/${token}`);
    const second = await get(`/__a2a__/share/${token}`);
    expect(second.text).toBe(first.text);
  });

  it("will not answer for a publication a PEER hosts", async () => {
    // The table holds both, and a peer's row carries the token OUR person
    // pasted. Serving a card for one would make this instance answer for
    // somebody else's agent.
    const token = mintA2aShareToken();
    await upsertA2aPublishedAgent({
      hostPeerId: "some-other-peer",
      hostAgentId: "theirs",
      displayName: "Theirs",
      shareToken: token,
    });
    const reply = await get(`/__a2a__/share/${token}`);
    expect(JSON.parse(reply.text)).toEqual({ v: 1, displayName: A2A_NEUTRAL_SHARE_NAME, picture: false });
  });

  it("refuses a verb it does not serve, and a deeper path it does not own", async () => {
    const token = await publishWithFace({ hostAgentId: "researcher", displayName: "Rae" });
    const posted = await fetch(`${origin}/__a2a__/share/${token}`, { method: "POST" });
    expect(posted.status).toBe(405);
    await posted.body?.cancel();
    // Two segments past the token is not this route's, so the server's own 404
    // answers rather than the handler inventing a surface.
    const deeper = await get(`/__a2a__/share/${token}/picture/extra`);
    expect(deeper.status).toBe(404);
  });

  it("stops a caller that hammers it", async () => {
    const token = await publishWithFace({ hostAgentId: "researcher", displayName: "Rae" });
    const statuses: number[] = [];
    for (let index = 0; index < 14; index += 1) {
      statuses.push((await get(`/__a2a__/share/${token}`)).status);
    }
    // The same bound the pairing route takes, from the same owner: ten a
    // minute per address, and every request charged because there is no
    // authenticated caller here to give an allowance back to.
    expect(statuses.filter((status) => status === 429).length).toBeGreaterThan(0);
  });
});

describe("GET /__a2a__/share/<token>/picture", () => {
  it("serves the published agent's own face", async () => {
    const token = await publishWithFace({ hostAgentId: "researcher", displayName: "Rae", withPicture: true });
    const response = await fetch(`${origin}/__a2a__/share/${token}/picture`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^image\//);
    // Through the same transform every avatar on this instance goes through,
    // so a hostile source image cannot be served at its original size.
    expect(Buffer.from(await response.arrayBuffer()).length).toBeGreaterThan(0);
    expect(response.headers.get("etag")).toBeTruthy();
  });

  it("sends at most 250 px of a face kept at full size, as a PNG", async () => {
    // The agent's picture is kept at 1024 px for the Agents page
    // (`agents/avatar-sizes.ts`); a stranger holding a link is sent the small
    // derivative every avatar that leaves this instance is.
    const token = await publishWithFace({ hostAgentId: "researcher", displayName: "Rae", withPicture: true });
    const sharp = (await import("sharp")).default;
    await giveAgentPicture(
      "researcher",
      await sharp({ create: { width: 2000, height: 1500, channels: 3, background: "#4f46e5" } })
        .png()
        .toBuffer(),
    );
    const kept = await sharp(fs.readFileSync(resolveAgentAvatarFile("researcher") ?? "")).metadata();
    expect(kept.width).toBe(1024);

    const response = await fetch(`${origin}/__a2a__/share/${token}/picture`);
    const bytes = Buffer.from(await response.arrayBuffer());

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    const sent = await sharp(bytes).metadata();
    expect(Math.max(sent.width ?? 0, sent.height ?? 0)).toBe(250);
  });

  it("has nothing to serve for a token whose card said there is no picture", async () => {
    const token = await publishWithFace({ hostAgentId: "faceless", displayName: "Rae" });
    expect((await get(`/__a2a__/share/${token}`)).text).toContain('"picture":false');
    expect((await get(`/__a2a__/share/${token}/picture`)).status).toBe(404);
  });

  it("will not serve an SVG, and the card does not advertise one", async () => {
    // `.svg` IS an accepted local avatar extension, and
    // `loadAgentAvatarHttpImage` falls back to the RAW bytes with a content
    // type from the file extension when the transcode throws -- so this route
    // could hand a stranger a scriptable document from this instance's own
    // origin. The importing side already refuses SVG however a peer labels it;
    // the publishing side is the one strangers can reach.
    const token = await publishWithFace({ hostAgentId: "researcher", displayName: "Rae", withSvgFace: true });
    // The card and the endpoint agree: it says there is no picture ...
    expect(JSON.parse((await get(`/__a2a__/share/${token}`)).text)).toMatchObject({ picture: false });
    // ... and asking anyway gets nothing.
    expect((await get(`/__a2a__/share/${token}/picture`)).status).toBe(404);
  });

  it("marks the bytes it does serve as not-to-be-sniffed", async () => {
    // The one header that makes "we declared it an image" binding on a browser
    // rather than a suggestion it may overrule, on a route a stranger reaches.
    const token = await publishWithFace({ hostAgentId: "researcher", displayName: "Rae", withPicture: true });
    const response = await fetch(`${origin}/__a2a__/share/${token}/picture`);
    await response.body?.cancel();
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("has nothing to serve for a token it does not know", async () => {
    expect((await get(`/__a2a__/share/${mintA2aShareToken()}/picture`)).status).toBe(404);
  });
});
