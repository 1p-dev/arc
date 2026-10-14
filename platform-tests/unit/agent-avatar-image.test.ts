import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const transcodeControl = vi.hoisted(() => ({
  calls: [] as Array<{ bytes: string; maxEdge: number }>,
  output: Buffer.from("resized-avatar"),
  fail: false,
}));

/**
 * Stub the TRANSCODER, not `sharp`.
 *
 * This suite used to mock "sharp", and that mock went inert when chunk 13 moved
 * the branding cluster into the runtime. The reason is worth keeping: the
 * transcoder reached sharp through `import("sharp" as string)` -- a cast added
 * by d2de4dd2b to stop tsc resolving a runtime-only dependency -- and a cast
 * specifier is an expression rather than a string literal, so it could never be
 * rewritten to a mock. It happened to resolve to the stub while the module sat
 * inside this project's transform scope; once it was runtime code imported
 * across the seam, real sharp loaded and rejected these fixtures, which are
 * short strings rather than images. Two of the three cases went red and the
 * third -- the fallback case -- kept passing, because real sharp throws on
 * "legacy-avatar" exactly as the stub was asked to.
 *
 * `agent-avatar-image.ts` imports precisely one thing, `compressMaster`, so
 * that is the seam to hold still. What this suite is about is caching,
 * regeneration when the source changes, and the legacy fallback; the 250px
 * bound is asserted through the argument, and how a transcoder honours it is
 * `branding-assets.test.ts`'s business.
 */
// The moved module imports `compressMaster` from the transcode module
// directly, so a double on the branding seam is inert.
vi.mock("../../runtime/src/branding/transcode.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  compressMaster: async (input: Buffer, maxEdge: number) => {
    transcodeControl.calls.push({ bytes: input.toString("utf8"), maxEdge });
    if (transcodeControl.fail) throw new Error("sharp failed");
    return transcodeControl.output;
  },
}));

import {
  clearAgentAvatarImageCacheForTests,
  loadAgentAvatarHttpImage,
} from "../../runtime/src/agents/avatar-http-image.js";

describe("agent avatar HTTP images", () => {
  let tempDir = "";

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-agent-avatar-"));
    clearAgentAvatarImageCacheForTests();
    transcodeControl.calls.length = 0;
    transcodeControl.fail = false;
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("serves a cached 250px derivative without changing the source", async () => {
    const avatarPath = path.join(tempDir, "avatar.webp");
    await fs.writeFile(avatarPath, "original-avatar");

    const first = await loadAgentAvatarHttpImage(avatarPath);
    const second = await loadAgentAvatarHttpImage(avatarPath);

    // The source stat rides out with the derivative so the HTTP route can build
    // its cache validators from the identity this entry was keyed on (#659).
    const stat = await fs.stat(avatarPath);
    expect(first).toEqual({
      data: transcodeControl.output,
      contentType: "image/png",
      modifiedMs: stat.mtimeMs,
      sourceSize: stat.size,
    });
    expect(second).toEqual(first);
    // Transcoded ONCE, at the 250px bound, from the source bytes: the second
    // call is served from the cache.
    expect(transcodeControl.calls).toEqual([{ bytes: "original-avatar", maxEdge: 250 }]);
    expect(await fs.readFile(avatarPath, "utf8")).toBe("original-avatar");
  });

  it("regenerates the derivative after the source changes", async () => {
    const avatarPath = path.join(tempDir, "avatar.png");
    await fs.writeFile(avatarPath, "first");
    await loadAgentAvatarHttpImage(avatarPath);

    await fs.writeFile(avatarPath, "a different source image");
    await loadAgentAvatarHttpImage(avatarPath);

    expect(transcodeControl.calls).toEqual([
      { bytes: "first", maxEdge: 250 },
      { bytes: "a different source image", maxEdge: 250 },
    ]);
  });

  it("falls back to the original bytes when a legacy picture cannot be transformed", async () => {
    // A picture saved before avatars were re-encoded at save time: its own
    // bytes, typed by its magic bytes rather than its name.
    const avatarPath = path.join(tempDir, "avatar.webp");
    await fs.writeFile(avatarPath, "GIF89a-legacy-avatar");
    transcodeControl.fail = true;

    const stat = await fs.stat(avatarPath);
    await expect(loadAgentAvatarHttpImage(avatarPath)).resolves.toEqual({
      data: Buffer.from("GIF89a-legacy-avatar"),
      contentType: "image/gif",
      modifiedMs: stat.mtimeMs,
      sourceSize: stat.size,
    });
  });

  it("serves nothing for a file that is not a picture, whatever its name", async () => {
    const avatarPath = path.join(tempDir, "avatar.gif");
    await fs.writeFile(avatarPath, "legacy-avatar");
    transcodeControl.fail = true;

    await expect(loadAgentAvatarHttpImage(avatarPath)).rejects.toThrow();
  });
});
