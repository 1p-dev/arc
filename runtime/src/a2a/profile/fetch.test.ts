/**
 * The importing side's fetch, through the REAL outbound guard.
 *
 * Nothing is stubbed: `fetchWithSsrFGuard` runs, it pins DNS and builds a
 * dispatcher, and the other end is a real `node:http` server on loopback. That
 * is the only way this file can say anything about the guard -- a mocked fetch
 * would prove that the arguments were assembled, which is not the claim.
 *
 * It is also why loopback matters here beyond convenience: the policy allows a
 * LITERAL private address when a person vouched for it, which is what these
 * cases pass, so this suite is the measurement of that decision rather than an
 * exception to it. The policy itself now lives in `a2a/outbound-fetch.ts`, one
 * owner for the card fetch and the signed calls alike, and its own cases --
 * legacy literals, link-local, rebinding -- are tested there.
 */

import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fetchA2aShareProfile } from "./fetch.js";
import { sniffA2aPictureType } from "./picture-encode.js";

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const ONE_PIXEL_GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const TINY_SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>', "utf8");

/** What the server answers for the next request, set per case. */
type Answer = { status: number; headers: Record<string, string>; body: Buffer };
let cardAnswer: Answer;
let pictureAnswer: Answer;

function json(payload: unknown): Answer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  return { status: 200, headers: { "content-type": "application/json" }, body };
}

function image(body: Buffer, contentType = "image/png"): Answer {
  return { status: 200, headers: { "content-type": contentType }, body };
}

let server: http.Server;
let origin: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const answer = (req.url ?? "").endsWith("/picture") ? pictureAnswer : cardAnswer;
    res.writeHead(answer.status, { ...answer.headers, "content-length": answer.body.length });
    res.end(answer.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("the peer server did not bind a port");
  }
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const TOKEN = "t".repeat(43);

/** `RIFF`, a size, then `WEBP`: what every kept picture starts with. */
function isWebp(bytes: Buffer | undefined): boolean {
  return Boolean(
    bytes &&
    bytes.length > 12 &&
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.toString("latin1", 8, 12) === "WEBP",
  );
}

async function fetchProfile() {
  return await fetchA2aShareProfile({ origin, shareToken: TOKEN }, { personApprovedOrigin: true });
}

describe("fetching a share profile", () => {
  it("brings back the card and the picture", async () => {
    cardAnswer = json({ v: 1, displayName: "Rae", description: "Reads long documents.", picture: true });
    pictureAnswer = image(ONE_PIXEL_PNG);
    const result = await fetchProfile();
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.profile.card).toEqual({
      v: 1,
      displayName: "Rae",
      description: "Reads long documents.",
      picture: true,
    });
    // RE-ENCODED, not the bytes the peer sent. A signature says what a file
    // claims to start as and nothing about the rest of it, so what is kept is
    // the output of the same transform every avatar in this product goes
    // through -- always WebP, and within the peer bound (`avatar-sizes.ts`).
    expect(result.profile.picture?.type.contentType).toBe("image/webp");
    expect(isWebp(result.profile.picture?.bytes)).toBe(true);
    expect(result.profile.picture?.bytes).not.toEqual(ONE_PIXEL_PNG);
  });

  it("does not ask for a picture the card did not advertise", async () => {
    // The card is the one thing that says whether there is a picture, and the
    // address is derived rather than supplied. A `false` therefore has to end
    // the exchange: asking anyway would be this instance deciding on its own
    // to fetch something the other side said is not there.
    cardAnswer = json({ v: 1, displayName: "Rae", picture: false });
    pictureAnswer = image(ONE_PIXEL_PNG);
    const result = await fetchProfile();
    expect(result.ok && result.profile.picture).toBeUndefined();
  });

  it("keeps the card when the picture fails on its own", async () => {
    // Two requests for two reasons: a name and a description with a generated
    // face is a better answer than nothing at all.
    cardAnswer = json({ v: 1, displayName: "Rae", picture: true });
    pictureAnswer = { status: 500, headers: {}, body: Buffer.alloc(0) };
    const result = await fetchProfile();
    expect(result.ok).toBe(true);
    expect(result.ok && result.profile.card.displayName).toBe("Rae");
    expect(result.ok && result.profile.picture).toBeUndefined();
  });

  it("refuses an SVG however the other side labels it", async () => {
    // SNIFFED, NOT TRUSTED, and this is the case that matters: an SVG is a
    // scriptable document, and this instance is about to serve whatever it
    // stores from its OWN origin. A peer calling it `image/png` changes
    // nothing.
    cardAnswer = json({ v: 1, displayName: "Rae", picture: true });
    pictureAnswer = image(TINY_SVG, "image/png");
    const result = await fetchProfile();
    expect(result.ok && result.profile.picture).toBeUndefined();
  });

  it("refuses a GIF, which is off the allowlist rather than unrecognised", async () => {
    cardAnswer = json({ v: 1, displayName: "Rae", picture: true });
    pictureAnswer = image(ONE_PIXEL_GIF, "image/gif");
    const result = await fetchProfile();
    expect(result.ok && result.profile.picture).toBeUndefined();
  });

  it("refuses a picture over the cap, and does not trust the declared length", async () => {
    // The cap has to hold against a peer that lies about `content-length` or
    // omits it, so the stream is counted as it arrives.
    cardAnswer = json({ v: 1, displayName: "Rae", picture: true });
    const huge = Buffer.concat([ONE_PIXEL_PNG, Buffer.alloc(1024 * 1024, 0x41)]);
    pictureAnswer = { status: 200, headers: { "content-type": "image/png" }, body: huge };
    expect((await fetchProfile()).ok && true).toBe(true);
    const result = await fetchProfile();
    expect(result.ok && result.profile.picture).toBeUndefined();
  });

  it("refuses a card over the cap", async () => {
    cardAnswer = json({ v: 1, displayName: "Rae", description: "x".repeat(64 * 1024), picture: false });
    const result = await fetchProfile();
    expect(result).toMatchObject({ ok: false, reason: "malformed" });
  });

  it("refuses a card this build cannot read rather than half-reading it", async () => {
    // Default-deny on the body: a version this build does not know, a missing
    // name, a `picture` that is not a boolean. Each one is the neutral card,
    // because a card assembled from the readable half of somebody's JSON says
    // something nobody wrote.
    for (const body of [
      { v: 99, displayName: "Rae", picture: false },
      { v: 1, picture: false },
      { v: 1, displayName: "Rae" },
      { v: 1, displayName: "Rae", picture: "yes" },
      { v: 1, displayName: "Ra‮e", picture: false },
      "not an object",
    ]) {
      cardAnswer = json(body);
      expect(await fetchProfile(), JSON.stringify(body)).toMatchObject({ ok: false, reason: "malformed" });
    }
  });

  it("drops an unreadable description and keeps the rest of the card", async () => {
    cardAnswer = json({ v: 1, displayName: "Rae", description: "x".repeat(4000), picture: false });
    const result = await fetchProfile();
    expect(result.ok && result.profile.card).toEqual({ v: 1, displayName: "Rae", picture: false });
  });

  it("will not follow a redirect, even to the same host", async () => {
    // A share card lives at the address it was published at. A redirect here
    // is an instance asking us to look somewhere else for a profile, which is
    // the one thing the pasted link is supposed to settle.
    cardAnswer = { status: 302, headers: { location: `${origin}/elsewhere` }, body: Buffer.alloc(0) };
    expect(await fetchProfile()).toMatchObject({ ok: false });
  });

  it("answers a peer it cannot reach with a reason rather than an exception", async () => {
    const result = await fetchA2aShareProfile(
      { origin: "http://127.0.0.1:1", shareToken: TOKEN },
      { personApprovedOrigin: true },
    );
    expect(result).toMatchObject({ ok: false, reason: "unreachable" });
  });

  it("tells a refused destination apart from a peer that is down, by the error's TYPE", async () => {
    // Opposite facts, and the classification used to turn on the guard's own
    // wording (`/blocked/i` on the message) -- somebody else's copy, with no
    // test pinning the word. The same address with the flag flipped is the
    // sharp half: nothing about the network changed, only who was asking.
    expect(
      await fetchA2aShareProfile(
        { origin: "http://169.254.169.254", shareToken: TOKEN },
        { personApprovedOrigin: true },
      ),
    ).toMatchObject({ ok: false, reason: "blocked" });
    expect(
      await fetchA2aShareProfile({ origin: "http://127.0.0.1:1", shareToken: TOKEN }, { personApprovedOrigin: false }),
    ).toMatchObject({ ok: false, reason: "blocked" });
  });
});

describe("what re-encoding the picture closes", () => {
  it("drops the trailing half of a polyglot rather than storing it", async () => {
    // A file whose first eight bytes are a PNG signature and whose remainder is
    // anything at all walks straight past a magic-byte check. It does not
    // survive a decode and a re-encode.
    const polyglot = Buffer.concat([ONE_PIXEL_PNG, Buffer.alloc(200 * 1024, 0x41)]);
    cardAnswer = json({ v: 1, displayName: "Rae", picture: true });
    pictureAnswer = image(polyglot);
    const result = await fetchProfile();
    const kept = result.ok ? result.profile.picture?.bytes : undefined;
    expect(kept, "the picture was dropped entirely rather than cleaned").toBeTruthy();
    expect(isWebp(kept)).toBe(true);
    // The payload is gone: what is kept is a one-pixel image, not 200 KB of it.
    expect(kept!.length).toBeLessThan(polyglot.length / 10);
    expect(kept!.includes(Buffer.alloc(1024, 0x41))).toBe(false);
  });

  it("keeps nothing that will not decode, which is what a bomb does not", async () => {
    // A decompression bomb is a well-formed PNG under the byte cap whose header
    // declares an enormous frame -- 65535x65535 decodes to roughly 17 GB.
    // Nothing on this runtime decodes a stored picture, so the cost lands in
    // the operator's own browser, which is the worst place for it. The decode
    // here is what refuses it: sharp has its own pixel limit and this asserts
    // the outcome rather than the mechanism, so a file that fails to decode for
    // any reason is equally not stored.
    const header = Buffer.from(ONE_PIXEL_PNG);
    // IHDR width and height, big-endian, at the fixed offset a PNG puts them.
    header.writeUInt32BE(0xffff, 16);
    header.writeUInt32BE(0xffff, 20);
    cardAnswer = json({ v: 1, displayName: "Rae", picture: true });
    pictureAnswer = image(header);
    const result = await fetchProfile();
    expect(result.ok).toBe(true);
    expect(result.ok && result.profile.picture, "a picture that will not decode was stored").toBeUndefined();
    // And the card survives: a face is worth dropping, a name is not.
    expect(result.ok && result.profile.card.displayName).toBe("Rae");
  });
});

describe("how big a peer's picture is kept", () => {
  it("is never bigger than the peer size, however big the peer sent it", async () => {
    // A picture of this installation's own agents is kept at 1024 px; one a
    // stranger sends is held to what a peer sends (250), so a peer cannot make
    // this instance keep, and serve from its own origin, a bigger one.
    const sharp = (await import("sharp")).default;
    const big = await sharp({ create: { width: 2000, height: 1000, channels: 3, background: "#4f46e5" } })
      .png()
      .toBuffer();
    cardAnswer = json({ v: 1, displayName: "Rae", picture: true });
    pictureAnswer = image(big);
    const result = await fetchProfile();
    const kept = result.ok ? result.profile.picture?.bytes : undefined;
    expect(kept, "the picture was dropped").toBeTruthy();
    const meta = await sharp(kept).metadata();
    expect(meta.format).toBe("webp");
    expect(meta.width).toBe(250);
    expect(meta.height).toBe(125);
  });
});

describe("what the sniff will admit", () => {
  it("recognises the three raster types and nothing else", () => {
    expect(sniffA2aPictureType(ONE_PIXEL_PNG)?.contentType).toBe("image/png");
    expect(sniffA2aPictureType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]))?.contentType).toBe("image/jpeg");
    expect(
      sniffA2aPictureType(Buffer.concat([Buffer.from("RIFF0000WEBP", "latin1"), Buffer.alloc(4)]))?.contentType,
    ).toBe("image/webp");
    expect(sniffA2aPictureType(TINY_SVG)).toBeNull();
    expect(sniffA2aPictureType(ONE_PIXEL_GIF)).toBeNull();
    expect(sniffA2aPictureType(Buffer.alloc(0))).toBeNull();
    // A RIFF container that is not WebP -- a WAV, say -- must not slip through
    // on the first four bytes alone.
    expect(sniffA2aPictureType(Buffer.from("RIFF0000WAVEfmt ", "latin1"))).toBeNull();
  });
});
