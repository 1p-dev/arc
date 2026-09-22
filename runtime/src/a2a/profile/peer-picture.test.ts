import http from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type A2aTestEnvironment, createA2aTestEnvironment } from "../a2a.test-helpers.js";
import { A2A_TWO_INSTANCE_TEST_ENV } from "../two-instance-test-mode.js";
import { A2A_SHARED_AVATAR_TYPES, findA2aSharedAvatar } from "./avatar-store.js";
import type { A2aPictureFetchResult, fetchA2aPicture } from "./fetch.js";
import {
  a2aPeerAuthorAvatarKey,
  a2aPeerPictureUrl,
  resetA2aPeerPictureMemory,
  resolveA2aPeerAuthorAvatar,
} from "./peer-picture.js";

/**
 * The hosting side importing the face of an agent speaking from the other side.
 *
 * The case that BITES is `fetches once`: without the store answering first,
 * every message from a peer's agent would be a request to that peer, which is
 * a tracking pixel run by this instance on the peer's behalf and a cost paid
 * per message for a picture that was already here.
 *
 * The fetch is a double in most cases, because the claim is about how often
 * and whether it is asked; the sniff case goes through the REAL pipeline to a
 * real loopback server, because what it proves is that bytes which are not an
 * image never reach the store.
 */

const ORIGIN = "https://asker.example";
const PATH = "/__avatars__/rae";
const PEER = "peer-acme";
const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

let env: A2aTestEnvironment;

function countingFetch(answer: () => Promise<A2aPictureFetchResult> | A2aPictureFetchResult) {
  const calls: Array<Parameters<typeof fetchA2aPicture>[0]> = [];
  const fetchPicture: typeof fetchA2aPicture = async (params) => {
    calls.push(params);
    return await answer();
  };
  return { calls, fetchPicture };
}

const png = (): A2aPictureFetchResult => ({
  ok: true,
  picture: { bytes: ONE_PIXEL_PNG, type: A2A_SHARED_AVATAR_TYPES[0] },
});

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-peer-picture-");
  resetA2aPeerPictureMemory();
});

afterEach(() => {
  resetA2aPeerPictureMemory();
  vi.unstubAllEnvs();
  env.dispose();
});

describe("a peer agent's picture on the hosting side", () => {
  it("fetches once from the stored origin, keeps it, and answers from the store after", async () => {
    const fetch = countingFetch(png);
    const first = await resolveA2aPeerAuthorAvatar(
      { peerId: PEER, returnOrigin: ORIGIN, avatarPath: PATH },
      { fetchPicture: fetch.fetchPicture },
    );
    const key = a2aPeerAuthorAvatarKey(PEER, PATH);
    expect(first).toMatch(new RegExp(`^/__avatars__/shared/${key}\\?v=`));
    expect(findA2aSharedAvatar(key), "the picture was not kept").not.toBeNull();
    expect(fetch.calls).toHaveLength(1);
    // The connection's own origin, the peer's path, and nothing the peer chose
    // about where to connect.
    expect(fetch.calls[0]?.url).toBe(`${ORIGIN}${PATH}`);
    expect(fetch.calls[0]?.destination.origin).toBe(ORIGIN);

    const second = await resolveA2aPeerAuthorAvatar(
      { peerId: PEER, returnOrigin: ORIGIN, avatarPath: PATH },
      { fetchPicture: fetch.fetchPicture },
    );
    expect(second).toBe(first);
    expect(fetch.calls, "a second message fetched the picture again").toHaveLength(1);
  });

  it("keys on the connection as well as the path, so two peers never share a face", () => {
    expect(a2aPeerAuthorAvatarKey("peer-a", PATH)).not.toBe(a2aPeerAuthorAvatarKey("peer-b", PATH));
    expect(a2aPeerAuthorAvatarKey(PEER, PATH)).toMatch(/^peer-[0-9a-f]{40}$/);
  });

  it("refuses a path with a scheme, a second slash or a climb, without a fetch", async () => {
    const fetch = countingFetch(png);
    for (const avatarPath of [
      "https://evil.example/x.png",
      "//evil.example/x.png",
      "/__avatars__/../admin",
      "/__avatars__/%2E%2E/admin",
      `/${"a".repeat(300)}`,
    ]) {
      expect(a2aPeerPictureUrl(ORIGIN, avatarPath), avatarPath).toBeNull();
      const answer = await resolveA2aPeerAuthorAvatar(
        { peerId: PEER, returnOrigin: ORIGIN, avatarPath },
        { fetchPicture: fetch.fetchPicture },
      );
      expect(answer, avatarPath).toBeUndefined();
    }
    expect(fetch.calls, "a refused path reached the network").toHaveLength(0);
  });

  it("does not retry a failed fetch on every message, and tries once more after an hour", async () => {
    let now = 1_000_000;
    const fetch = countingFetch(() => ({ ok: false, reason: "unreachable", detail: "HTTP 404" }));
    const ask = () =>
      resolveA2aPeerAuthorAvatar(
        { peerId: PEER, returnOrigin: ORIGIN, avatarPath: PATH },
        { fetchPicture: fetch.fetchPicture, now: () => now },
      );

    expect(await ask()).toBeUndefined();
    expect(await ask()).toBeUndefined();
    expect(await ask()).toBeUndefined();
    expect(fetch.calls, "a failed fetch was retried per message").toHaveLength(1);
    expect(findA2aSharedAvatar(a2aPeerAuthorAvatarKey(PEER, PATH)), "a failed fetch wrote something").toBeNull();

    now += 60 * 60 * 1000 + 1;
    await ask();
    expect(fetch.calls).toHaveLength(2);
  });

  it("does not hold a message for a slow peer, and the next message carries the face", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetch = countingFetch(async () => {
      await gate;
      return png();
    });
    const ask = () =>
      resolveA2aPeerAuthorAvatar(
        { peerId: PEER, returnOrigin: ORIGIN, avatarPath: PATH },
        { fetchPicture: fetch.fetchPicture, waitMs: 20 },
      );

    expect(await ask(), "the first message waited past its window").toBeUndefined();
    // Still running: the second message joins it rather than starting another.
    expect(await ask()).toBeUndefined();
    release?.();
    await vi.waitFor(() => expect(findA2aSharedAvatar(a2aPeerAuthorAvatarKey(PEER, PATH))).not.toBeNull());
    expect(await ask()).toMatch(/^\/__avatars__\/shared\/peer-/);
    expect(fetch.calls).toHaveLength(1);
  });

  it("does not fail the message when the import itself throws", async () => {
    const fetch = countingFetch(() => {
      throw new Error("boom");
    });
    await expect(
      resolveA2aPeerAuthorAvatar(
        { peerId: PEER, returnOrigin: ORIGIN, avatarPath: PATH },
        { fetchPicture: fetch.fetchPicture },
      ),
    ).resolves.toBeUndefined();
  });
});

describe("a peer agent's picture through the real pipeline", () => {
  let server: http.Server;
  let origin: string;
  let answer: { contentType: string; body: Buffer };
  let requests: number;

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      requests += 1;
      res.writeHead(200, { "content-type": answer.contentType, "content-length": answer.body.length });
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

  beforeEach(() => {
    requests = 0;
    // Two instances on one box are the one case a loopback return origin may
    // be opened, and this is that case; `two-instance-test-mode.ts` owns it.
    vi.stubEnv("EASY_TEST_HARNESS_PROVIDER", "1");
    vi.stubEnv(A2A_TWO_INSTANCE_TEST_ENV, "1000");
  });

  it("keeps a real picture", async () => {
    answer = { contentType: "image/png", body: ONE_PIXEL_PNG };
    const kept = await resolveA2aPeerAuthorAvatar(
      { peerId: PEER, returnOrigin: origin, avatarPath: PATH },
      { waitMs: 10_000 },
    );
    expect(kept).toMatch(/^\/__avatars__\/shared\/peer-/);
    expect(requests).toBe(1);
  });

  it("refuses an answer that says it is an image and is not one, and keeps nothing", async () => {
    answer = { contentType: "image/png", body: Buffer.from("<html><script>alert(1)</script></html>", "utf8") };
    const kept = await resolveA2aPeerAuthorAvatar(
      { peerId: PEER, returnOrigin: origin, avatarPath: PATH },
      { waitMs: 10_000 },
    );
    expect(kept).toBeUndefined();
    expect(requests).toBe(1);
    expect(findA2aSharedAvatar(a2aPeerAuthorAvatarKey(PEER, PATH)), "bytes that are not an image were kept").toBeNull();
  });
});
