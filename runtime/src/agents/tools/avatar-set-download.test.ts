/**
 * `avatar_set` downloading a picture an agent named by URL (operator,
 * 2026-10-27: "they should be processed properly"). It went through a plain
 * `fetch` that followed any redirect and read any size; it now goes through the
 * SSRF guard with a redirect limit and the upload size cap.
 */
import { describe, expect, it, vi } from "vitest";
import { AVATAR_UPLOAD_MAX_BYTES } from "../avatar-upload.js";
import { downloadAvatarImage } from "./avatar-set-tool.js";

// A literal public address, so the guard needs no DNS lookup.
const PUBLIC = "http://93.184.216.34";

function respond(body: BodyInit, init: ResponseInit & { headers?: Record<string, string> } = {}) {
  return new Response(body, { status: 200, headers: { "content-type": "image/png" }, ...init });
}

describe("avatar_set's download", () => {
  it("returns a public picture's bytes", async () => {
    const fetchImpl = vi.fn(async () => respond(new Uint8Array([1, 2, 3])));
    await expect(downloadAvatarImage(`${PUBLIC}/face.png`, fetchImpl)).resolves.toEqual(Buffer.from([1, 2, 3]));
  });

  it.each([
    "http://127.0.0.1/face.png",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.5/face.png",
    "http://[::1]/face.png",
    "http://localhost/face.png",
  ])("refuses a private or local address (%s) without fetching it", async (url) => {
    const fetchImpl = vi.fn(async () => respond(new Uint8Array([1])));
    await expect(downloadAvatarImage(url, fetchImpl)).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("checks every redirect hop, so a public address cannot bounce it inside", async () => {
    const fetchImpl = vi.fn(async () =>
      respond("", { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } }),
    );
    await expect(downloadAvatarImage(`${PUBLIC}/face.png`, fetchImpl)).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("stops reading past the upload limit", async () => {
    const fetchImpl = vi.fn(async () => respond(new Uint8Array(AVATAR_UPLOAD_MAX_BYTES + 1)));
    await expect(downloadAvatarImage(`${PUBLIC}/huge.png`, fetchImpl)).rejects.toThrow(/too large/i);
  });

  it("refuses an answer that does not even claim to be an image", async () => {
    const fetchImpl = vi.fn(async () => respond("<html></html>", { headers: { "content-type": "text/html" } }));
    await expect(downloadAvatarImage(`${PUBLIC}/face.png`, fetchImpl)).rejects.toThrow(/Not an image/);
  });
});
