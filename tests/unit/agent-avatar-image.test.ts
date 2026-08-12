import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const sharpControl = vi.hoisted(() => ({
  resizeCalls: [] as Array<[number, number, Record<string, unknown>]>,
  output: Buffer.from("resized-avatar"),
  fail: false,
}));

vi.mock("sharp", () => ({
  default: () => {
    const chain = {
      resize: (width: number, height: number, options: Record<string, unknown>) => {
        sharpControl.resizeCalls.push([width, height, options]);
        return chain;
      },
      png: () => chain,
      toBuffer: async () => {
        if (sharpControl.fail) throw new Error("sharp failed");
        return sharpControl.output;
      },
    };
    return chain;
  },
}));

import {
  clearAgentAvatarImageCacheForTests,
  loadAgentAvatarHttpImage,
} from "../../plugin/src/agent-avatar-image.js";

describe("agent avatar HTTP images", () => {
  let tempDir = "";

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "easy-agent-avatar-"));
    clearAgentAvatarImageCacheForTests();
    sharpControl.resizeCalls.length = 0;
    sharpControl.fail = false;
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("serves a cached 150px derivative without changing the source", async () => {
    const avatarPath = path.join(tempDir, "avatar.webp");
    await fs.writeFile(avatarPath, "original-avatar");

    const first = await loadAgentAvatarHttpImage(avatarPath);
    const second = await loadAgentAvatarHttpImage(avatarPath);

    expect(first).toEqual({ data: sharpControl.output, contentType: "image/png" });
    expect(second).toEqual(first);
    expect(sharpControl.resizeCalls).toEqual([
      [150, 150, { fit: "inside", withoutEnlargement: true }],
    ]);
    expect(await fs.readFile(avatarPath, "utf8")).toBe("original-avatar");
  });

  it("regenerates the derivative after the source changes", async () => {
    const avatarPath = path.join(tempDir, "avatar.png");
    await fs.writeFile(avatarPath, "first");
    await loadAgentAvatarHttpImage(avatarPath);

    await fs.writeFile(avatarPath, "a different source image");
    await loadAgentAvatarHttpImage(avatarPath);

    expect(sharpControl.resizeCalls).toHaveLength(2);
  });

  it("falls back to the original bytes when a legacy image cannot be transformed", async () => {
    const avatarPath = path.join(tempDir, "avatar.gif");
    await fs.writeFile(avatarPath, "legacy-avatar");
    sharpControl.fail = true;

    await expect(loadAgentAvatarHttpImage(avatarPath)).resolves.toEqual({
      data: Buffer.from("legacy-avatar"),
      contentType: "image/gif",
    });
  });
});
