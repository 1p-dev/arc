/**
 * A roster member's face takes the share destination, through the REAL
 * outbound guard (private-repo/1p/plans/shared-documents/details/build-log.md, "### live-fixes", Left).
 * DNS and the socket are stubbed underneath the guard the way
 * `client.reach.test.ts` stubs them, so the guard's own checks decide.
 *
 * The live failure: the share calls reached a member whose public name
 * resolves to its LAN address, and its face, fetched under pairing's
 * literal-only rule, never loaded.
 */

import { isIP } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { findA2aSharedAvatarPath } from "../a2a/profile/avatar-store.js";
import { fetchA2aPicture } from "../a2a/profile/fetch.js";
import {
  a2aPeerAuthorAvatarKey,
  resetA2aPeerPictureMemory,
  resolveA2aPeerAuthorAvatar,
} from "../a2a/profile/peer-picture.js";
import { A2A_TWO_INSTANCE_TEST_ENV } from "../a2a/two-instance-test-mode.js";
import { setShareGuardStubsForTests } from "./client.js";
import { fetchShareMemberFace } from "./faces.js";
import { sharePeerId } from "./paths.js";
import { shareUuid } from "./sharing.test-helpers.js";

const AVATAR_PATH = "/__avatars__/rae";
const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

let env: A2aTestEnvironment;
/** What each name resolves to, as the box's DNS would answer. */
let dns: Record<string, string>;
/** Requests that got past the guard to the socket. */
let reached: string[];

const lookupFn = (async (hostname: string) => {
  // A literal resolves to itself, as the system resolver answers it.
  const address = dns[hostname] ?? (isIP(hostname) ? hostname : undefined);
  if (!address) {
    throw new Error(`no such host: ${hostname}`);
  }
  return [{ address, family: address.includes(":") ? 6 : 4 }];
}) as never;

const fetchImpl = (async (url: string | URL | Request) => {
  reached.push(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
  return new Response(new Uint8Array(ONE_PIXEL_PNG), { status: 200, headers: { "content-type": "image/png" } });
}) as typeof fetch;

beforeEach(() => {
  env = createA2aTestEnvironment("sharing-faces-reach-");
  vi.stubEnv(A2A_TWO_INSTANCE_TEST_ENV, "");
  resetA2aPeerPictureMemory();
  dns = {};
  reached = [];
  setShareGuardStubsForTests({ lookupFn, fetchImpl });
});

afterEach(() => {
  setShareGuardStubsForTests(undefined);
  resetA2aPeerPictureMemory();
  vi.unstubAllEnvs();
  env.dispose();
});

async function faceOf(address: string): Promise<string | null> {
  const share = { localId: shareUuid(), shareId: shareUuid() };
  const participantId = shareUuid();
  await fetchShareMemberFace(share, {
    participantId,
    address,
    profile: { displayName: "Rae", installation: "Horizon", avatarPath: AVATAR_PATH },
    isSelf: false,
  });
  return findA2aSharedAvatarPath(a2aPeerAuthorAvatarKey(sharePeerId(share.shareId, participantId), AVATAR_PATH));
}

describe("a share member's face reaches the roster address on the LAN and nothing nearer", () => {
  it("fetches and keeps the face of a member whose public name resolves to 192.168.1.20", async () => {
    dns["1p.example"] = "192.168.1.20";
    await expect(faceOf("https://1p.example")).resolves.toMatch(/^\/__avatars__\/shared\/peer-/);
    expect(reached).toEqual([`https://1p.example${AVATAR_PATH}`]);
  });

  it("refuses a member whose name resolves to loopback, and a loopback literal, before the socket", async () => {
    dns["loop.example"] = "127.0.0.1";
    await expect(faceOf("https://loop.example")).resolves.toBeNull();
    await expect(faceOf("https://127.0.0.1")).resolves.toBeNull();
    expect(reached).toEqual([]);
  });

  it("leaves pairing's own picture fetch on its literal rule: the same LAN name is refused there", async () => {
    dns["1p.example"] = "192.168.1.20";
    await expect(
      resolveA2aPeerAuthorAvatar(
        { peerId: "peer-paired", returnOrigin: "https://1p.example", avatarPath: AVATAR_PATH },
        { fetchPicture: (call) => fetchA2aPicture({ ...call, lookupFn, fetchImpl }) },
      ),
    ).resolves.toBeUndefined();
    expect(reached).toEqual([]);
  });
});
