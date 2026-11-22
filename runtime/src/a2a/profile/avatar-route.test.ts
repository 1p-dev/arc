/**
 * The imported picture on disk, and the route that serves it back.
 *
 * Real files under a real state directory, through the canon resolver, and a
 * real `node:http` server over the real handler: the store and the route are
 * one seam and testing either without the other proves half of it.
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type A2aTestEnvironment, createA2aTestEnvironment } from "../a2a.test-helpers.js";
import { handleA2aSharedAvatarRequest } from "./avatar-route.js";
import {
  A2A_SHARED_AVATAR_TYPES,
  a2aSharedAvatarPath,
  findA2aSharedAvatar,
  findA2aSharedAvatarPath,
  isA2aSharedAvatarKey,
  pendingA2aSharedAvatarKey,
  pruneA2aSharedAvatarPreviews,
  removeA2aSharedAvatar,
  writeA2aSharedAvatar,
  writeA2aSharedAvatarSync,
} from "./avatar-store.js";

const PNG = A2A_SHARED_AVATAR_TYPES[0];
const WEBP = A2A_SHARED_AVATAR_TYPES[2];
const BYTES = Buffer.from("not really an image, and this module does not decode one", "utf8");

let env: A2aTestEnvironment;
let server: http.Server;
let origin: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    void handleA2aSharedAvatarRequest(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(404).end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("the avatar route server did not bind a port");
  }
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-shared-avatar-");
});

afterEach(() => {
  env.dispose();
});

describe("the imported picture on disk", () => {
  it("writes under the state directory, through the canon resolver", async () => {
    const written = await writeA2aSharedAvatar({ key: "acme-researcher", bytes: BYTES, type: PNG });
    expect(written).not.toBeNull();
    // Never the developer's home, and never the config home: an instance's
    // state directory is /data/state on k8s and elsewhere on bare metal, and
    // the resolver is the only thing that knows which.
    expect(written?.filePath.startsWith(path.join(env.directory, "a2a", "shared-avatars"))).toBe(true);
    expect(fs.readFileSync(written!.filePath)).toEqual(BYTES);
    expect(findA2aSharedAvatar("acme-researcher")?.contentType).toBe("image/png");
  });

  it("leaves one file when the format changes between two refreshes", async () => {
    await writeA2aSharedAvatar({ key: "acme-researcher", bytes: BYTES, type: PNG });
    await writeA2aSharedAvatar({ key: "acme-researcher", bytes: BYTES, type: WEBP });
    const directory = path.join(env.directory, "a2a", "shared-avatars");
    expect(fs.readdirSync(directory)).toEqual(["acme-researcher.webp"]);
    // And the lookup answers the new one rather than whichever extension comes
    // first in the list.
    expect(findA2aSharedAvatar("acme-researcher")?.contentType).toBe("image/webp");
  });

  it("refuses a key that could leave the directory", async () => {
    for (const key of ["../escape", "a/b", "", "UPPER", ".hidden", "x".repeat(65)]) {
      expect(isA2aSharedAvatarKey(key), key).toBe(false);
      expect(await writeA2aSharedAvatar({ key, bytes: BYTES, type: PNG }), key).toBeNull();
    }
    // The control: an ordinary local agent id, which is what `normalizeAgentId`
    // produces, is accepted.
    expect(isA2aSharedAvatarKey("acme-researcher-2")).toBe(true);
  });

  it("writes a full-size WebP under no key that is a path trick, whatever the spelling", async () => {
    const directory = path.join(env.directory, "a2a", "shared-avatars");
    const tricks = [
      "%2e%2e%2fescape", // percent-encoded traversal, which a key is never decoded from
      "%252e%252e%252fescape", // double-encoded
      "..\\escape", // a backslash separator
      "/etc/passwd", // absolute
      "C:\\Windows\\x", // a Windows drive
      "a\0b", // a NUL
      "a\nb", // a newline
      "\uff41cme", // a full-width letter that folds to a plain one under normalization
      "cafe\u0301", // a combining mark: differs from "café" only by normalization
      "-leading-dash",
    ];
    for (const key of tricks) {
      expect(isA2aSharedAvatarKey(key), JSON.stringify(key)).toBe(false);
      expect(await writeA2aSharedAvatar({ key, bytes: BYTES, type: WEBP }), JSON.stringify(key)).toBeNull();
    }
    // Nothing was written anywhere: not in the directory, and not beside it.
    expect(fs.existsSync(directory) ? fs.readdirSync(directory) : []).toEqual([]);
    expect(fs.readdirSync(env.directory).filter((entry) => entry.includes("escape"))).toEqual([]);
  });

  it("writes through no link at the target: the link is replaced, and what it pointed at is untouched", async () => {
    const directory = path.join(env.directory, "a2a", "shared-avatars");
    fs.mkdirSync(directory, { recursive: true });
    const victim = path.join(env.directory, "1p.json");
    fs.writeFileSync(victim, "{}");

    for (const [index, write] of [
      async (key: string) => await writeA2aSharedAvatar({ key, bytes: BYTES, type: WEBP }),
      (key: string) => writeA2aSharedAvatarSync({ key, bytes: BYTES, type: WEBP }),
    ].entries()) {
      const key = `acme-link-${index}`;
      const target = path.join(directory, `${key}.webp`);
      fs.symlinkSync(victim, target);

      expect(await write(key), key).not.toBeNull();

      expect(fs.readFileSync(victim, "utf8"), key).toBe("{}");
      expect(fs.lstatSync(target).isSymbolicLink(), key).toBe(false);
      expect(fs.readFileSync(target), key).toEqual(BYTES);
    }
  });

  it("leaves no temporary file beside a picture it wrote, or after a write that fails", async () => {
    await writeA2aSharedAvatar({ key: "acme-researcher", bytes: BYTES, type: WEBP });
    const directory = path.join(env.directory, "a2a", "shared-avatars");
    expect(fs.readdirSync(directory)).toEqual(["acme-researcher.webp"]);

    // A directory where the file goes: the rename cannot replace it, the write fails, and no temporary file stays.
    fs.rmSync(path.join(directory, "acme-researcher.webp"));
    fs.mkdirSync(path.join(directory, "acme-researcher.webp"));
    await expect(writeA2aSharedAvatar({ key: "acme-researcher", bytes: BYTES, type: WEBP })).rejects.toThrow();
    expect(fs.readdirSync(directory).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("drops a preview nobody paired with, and keeps an imported agent's", async () => {
    const pending = pendingA2aSharedAvatarKey("abc123");
    await writeA2aSharedAvatar({ key: pending, bytes: BYTES, type: PNG });
    await writeA2aSharedAvatar({ key: "acme-researcher", bytes: BYTES, type: PNG });

    // Nothing is old yet.
    expect(await pruneA2aSharedAvatarPreviews({ olderThanMs: 60_000 })).toBe(0);

    // An hour later, with the clock injected rather than waited out.
    const later = () => Date.now() + 60 * 60 * 1000;
    expect(await pruneA2aSharedAvatarPreviews({ olderThanMs: 60_000, now: later })).toBe(1);
    expect(findA2aSharedAvatar(pending)).toBeNull();
    // A roster row's picture belongs to the row and goes with it, not with a
    // clock.
    expect(findA2aSharedAvatar("acme-researcher")).not.toBeNull();
  });

  it("forgets a key on request", async () => {
    await writeA2aSharedAvatar({ key: "acme-researcher", bytes: BYTES, type: PNG });
    await removeA2aSharedAvatar("acme-researcher");
    expect(findA2aSharedAvatar("acme-researcher")).toBeNull();
    // Safe when there is nothing there.
    await expect(removeA2aSharedAvatar("acme-researcher")).resolves.toBeUndefined();
  });

  it("builds a same-origin path with a fingerprint on it", async () => {
    const written = await writeA2aSharedAvatar({ key: "acme-researcher", bytes: BYTES, type: PNG });
    const url = findA2aSharedAvatarPath("acme-researcher");
    expect(url).toBe(a2aSharedAvatarPath("acme-researcher", written!.modifiedMs));
    expect(url?.startsWith("/__avatars__/shared/")).toBe(true);
    // Never absolute: the browser must not be handed an address on somebody
    // else's host, and this is the half that makes a local one available.
    expect(url?.startsWith("http")).toBe(false);
    expect(findA2aSharedAvatarPath("nothing-here")).toBeNull();
  });
});

describe("GET /__avatars__/shared/<key>", () => {
  it("serves the bytes with the type the SNIFF chose", async () => {
    await writeA2aSharedAvatar({ key: "acme-researcher", bytes: BYTES, type: WEBP });
    const response = await fetch(`${origin}/__avatars__/shared/acme-researcher`);
    expect(response.status).toBe(200);
    // From the extension the importer wrote, which came from the magic bytes
    // and never from anything a peer declared.
    expect(response.headers.get("content-type")).toBe("image/webp");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(BYTES);
    expect(response.headers.get("etag")).toBeTruthy();
  });

  it("marks the bytes as not-to-be-sniffed", async () => {
    // These are the first bytes under `/__avatars__` that a STRANGER supplied,
    // served from this instance's own origin under a type decided from eight
    // magic bytes.
    await writeA2aSharedAvatar({ key: "acme-researcher", bytes: BYTES, type: PNG });
    const response = await fetch(`${origin}/__avatars__/shared/acme-researcher`);
    await response.body?.cancel();
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("answers a matching fingerprint immutably and a stale one with a validator", async () => {
    const written = await writeA2aSharedAvatar({ key: "acme-researcher", bytes: BYTES, type: PNG });
    const fresh = await fetch(`${origin}${a2aSharedAvatarPath("acme-researcher", written!.modifiedMs)}`);
    await fresh.body?.cancel();
    expect(fresh.headers.get("cache-control")).toContain("immutable");

    const stale = await fetch(`${origin}/__avatars__/shared/acme-researcher?v=nonsense`);
    await stale.body?.cancel();
    expect(stale.headers.get("cache-control")).not.toContain("immutable");
    expect(stale.headers.get("etag")).toBeTruthy();
  });

  it("answers a conditional request with 304 rather than the whole body", async () => {
    await writeA2aSharedAvatar({ key: "acme-researcher", bytes: BYTES, type: PNG });
    const first = await fetch(`${origin}/__avatars__/shared/acme-researcher`);
    await first.body?.cancel();
    const etag = first.headers.get("etag") ?? "";
    const again = await fetch(`${origin}/__avatars__/shared/acme-researcher`, {
      headers: { "if-none-match": etag },
    });
    expect(again.status).toBe(304);
  });

  it("has nothing for a key it does not hold, and will not leave its directory", async () => {
    expect((await fetch(`${origin}/__avatars__/shared/nothing-here`)).status).toBe(404);
    const escape = await fetch(`${origin}/__avatars__/shared/${encodeURIComponent("../../1p.db")}`);
    expect(escape.status).toBe(404);
    // Double-encoded, so a proxy that decodes once still hands this route `%2e%2e`.
    const twice = await fetch(`${origin}/__avatars__/shared/${encodeURIComponent(encodeURIComponent("../../1p.db"))}`);
    expect(twice.status).toBe(404);
  });

  it("serves a kept WebP as image/webp, nosniff, immutably under its own fingerprint", async () => {
    const written = await writeA2aSharedAvatar({ key: "acme-researcher", bytes: BYTES, type: WEBP });

    const response = await fetch(`${origin}${a2aSharedAvatarPath("acme-researcher", written!.modifiedMs)}`);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/webp");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  });

  it("does not own a path that is not its own", async () => {
    // It answers false, so the ordinary agent-avatar handler beyond it still
    // gets its turn.
    expect((await fetch(`${origin}/__avatars__/some-agent`)).status).toBe(404);
  });
});
