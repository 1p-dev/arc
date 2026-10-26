import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { isShareUuid } from "../paths.js";
import { shareAskDecoy } from "./ask-decoy.js";

const SECRET = randomBytes(32); // secret-scan-ok: random bytes made by the test

describe("the ask decoy is derived, not remembered (finding 23)", () => {
  it("survives a thousand other probes and a restart byte for byte", () => {
    const probe = { keyId: "key-a", tokenDigest: "a".repeat(64) };
    const first = shareAskDecoy(probe, SECRET);
    for (let index = 0; index < 1000; index += 1) {
      shareAskDecoy({ keyId: `key-${index}`, tokenDigest: `${index}`.padStart(64, "0") }, SECRET);
    }
    // A restart reads the same secret from its file; nothing else is held.
    const afterRestart = shareAskDecoy(probe, Buffer.from(SECRET));
    expect(afterRestart).toEqual(first);
  });

  it("is uuid-shaped and differs by key and by token", () => {
    const one = shareAskDecoy({ keyId: "key-a", tokenDigest: "a".repeat(64) }, SECRET);
    const byKey = shareAskDecoy({ keyId: "key-b", tokenDigest: "a".repeat(64) }, SECRET);
    const byToken = shareAskDecoy({ keyId: "key-a", tokenDigest: "b".repeat(64) }, SECRET); // secret-scan-ok: a test fixture, not a credential
    expect(isShareUuid(one?.requestId)).toBe(true);
    expect(isShareUuid(one?.shareId)).toBe(true);
    expect(byKey?.requestId).not.toBe(one?.requestId);
    expect(byToken?.shareId).not.toBe(one?.shareId);
  });

  it("answers nothing without a secret", () => {
    expect(shareAskDecoy({ keyId: "k", tokenDigest: "d" }, null)).toBeNull();
  });
});
