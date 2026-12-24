import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeA2aSharedAvatar } from "../a2a/profile/avatar-store.js";
import { a2aPeerAuthorAvatarKey } from "../a2a/profile/peer-picture.js";
import { contactAvatarKey } from "../flowdown/runtime/contact-avatar-key.js";
import { shareMemberAvatarUrl } from "./faces.js";

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

let stateDir: string;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "sharing-faces-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(stateDir, { recursive: true, force: true });
});

async function store(key: string): Promise<string> {
  await writeA2aSharedAvatar({ key, bytes: ONE_PIXEL_PNG, type: { contentType: "image/png", ext: ".png" } });
  return key;
}

describe("a share member's face", () => {
  it("is the stored picture under the peer key its roster row names", async () => {
    const key = await store(a2aPeerAuthorAvatarKey("peer-1", "/__avatars__/rae"));
    expect(shareMemberAvatarUrl({ avatarKey: key })).toContain(`/__avatars__/shared/${key}`);
    expect(shareMemberAvatarUrl({ avatarKey: null })).toBeNull();
  });

  it("is never a contact's or an agent's own picture, though the store holds it", async () => {
    for (const key of [await store(contactAvatarKey("contact-1")), await store("researcher")]) {
      expect(shareMemberAvatarUrl({ avatarKey: key }), key).toBeNull();
    }
  });
});
