import { describe, expect, it } from "vitest";
import { MOVE_AUTH_HEADER, MOVE_CLAIM_HEADER, MOVE_PULLER_HEADER } from "../../canon/wire-headers.js";
import { moveSourceSidePeerId } from "../full-contracts.js";
import {
  MOVE_SIGNATURE_WINDOW_MS,
  MoveNonceCache,
  carriesMoveAuth,
  decodeMovePuller,
  encodeMovePuller,
  moveKeyId,
  moveSigningKey,
  newMoveToken,
  signMoveRequest,
  verifyMoveRequest,
} from "./auth.js";

const SECRET = newMoveToken(); // secret-scan-ok: a random key made by the test
const KEY = moveSigningKey(SECRET);
const KEY_ID = moveKeyId(SECRET);
const CLAIM = newMoveToken();
const NOW = 1_800_000_000_000;
const URL_ = "https://old.example.test/__files__/xfer_abc/receipt?x=1";

function request(headers: Record<string, string>, over: { method?: string; url?: string } = {}) {
  return { headers, method: over.method ?? "POST", url: over.url ?? "/__files__/xfer_abc/receipt?x=1" };
}

function verify(req: ReturnType<typeof request>, body: Buffer | null, now = NOW, nonces = new MoveNonceCache()) {
  return verifyMoveRequest(req, body, {
    keyFor: (keyId) => (keyId === KEY_ID ? KEY : null),
    nonces,
    now,
  });
}

describe("move request signatures", () => {
  it("names the holder exactly as the contract's peer id does", () => {
    expect(`code:${KEY_ID}`).toBe(moveSourceSidePeerId(SECRET));
    // The stored key is derived: it is not the secret, and the secret cannot be read back from it.
    expect(KEY.toString("base64url")).not.toBe(SECRET);
  });

  it("verifies a request signed with the code's key, and says who signed it", () => {
    const body = Buffer.from('{"v":1}');
    const headers = signMoveRequest({
      key: KEY,
      keyId: KEY_ID,
      method: "POST",
      url: URL_,
      claim: CLAIM,
      body,
      puller: { peerId: "new-peer", label: "new.example.test" },
      now: NOW,
    });
    expect(verify(request(headers), body)).toEqual({
      keyId: KEY_ID,
      peerId: `code:${KEY_ID}`,
      claim: CLAIM,
      puller: { peerId: "new-peer", label: "new.example.test" },
    });
    // The secret itself is nowhere on the wire.
    expect(JSON.stringify(headers)).not.toContain(SECRET);
  });

  it("refuses a request whose method, path, body, claim or puller changed after signing", () => {
    const body = Buffer.from("receipt");
    const headers = signMoveRequest({
      key: KEY,
      keyId: KEY_ID,
      method: "POST",
      url: URL_,
      claim: CLAIM,
      body,
      puller: { peerId: "new-peer", label: null },
      now: NOW,
    });
    expect(verify(request(headers, { method: "GET" }), body)).toBeNull();
    expect(verify(request(headers, { url: "/__files__/xfer_abd/receipt?x=1" }), body)).toBeNull();
    expect(verify(request(headers), Buffer.from("receipT"))).toBeNull();
    expect(verify(request({ ...headers, [MOVE_CLAIM_HEADER]: newMoveToken() }), body)).toBeNull();
    expect(
      verify(request({ ...headers, [MOVE_PULLER_HEADER]: encodeMovePuller({ peerId: "other", label: null }) }), body),
    ).toBeNull();
  });

  it("refuses an unknown key, a stale or future time, and a replayed nonce", () => {
    const headers = signMoveRequest({ key: KEY, keyId: KEY_ID, method: "POST", url: URL_, claim: CLAIM, now: NOW });
    const other = newMoveToken();
    const foreign = signMoveRequest({
      key: moveSigningKey(other),
      keyId: moveKeyId(other),
      method: "POST",
      url: URL_,
      claim: CLAIM,
      now: NOW,
    });
    expect(verify(request(foreign), null)).toBeNull();
    expect(verify(request(headers), null, NOW + MOVE_SIGNATURE_WINDOW_MS + 1)).toBeNull();
    expect(verify(request(headers), null, NOW - MOVE_SIGNATURE_WINDOW_MS - 1)).toBeNull();
    const nonces = new MoveNonceCache();
    expect(verify(request(headers), null, NOW, nonces)).not.toBeNull();
    expect(verify(request(headers), null, NOW, nonces)).toBeNull();
    // A key signed with the right key id but the wrong key.
    const [prefix] = headers[MOVE_AUTH_HEADER].split(";s=");
    expect(verify(request({ ...headers, [MOVE_AUTH_HEADER]: `${prefix};s=${"A".repeat(43)}` }), null)).toBeNull();
  });

  it("sends our header names only, and reads a request under any spelling", () => {
    const body = Buffer.from("receipt");
    const puller = { peerId: "new-peer", label: "new.example.test" };
    const headers = signMoveRequest({
      key: KEY,
      keyId: KEY_ID,
      method: "POST",
      url: URL_,
      claim: CLAIM,
      body,
      puller,
      now: NOW,
    });
    // No build from before the rename is supported, so nothing goes out under an old name.
    expect(Object.keys(headers).every((name) => name.startsWith("x-player-one-"))).toBe(true);

    // The names are outside the signature: the same request under the old names still verifies.
    const renamed = Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [name.replace(/^x-player-one-/u, "x-easy-"), value]),
    );
    expect(carriesMoveAuth(request(renamed))).toBe(true);
    expect(verify(request(renamed), body)).toEqual({ keyId: KEY_ID, peerId: `code:${KEY_ID}`, claim: CLAIM, puller });

    // Ours is read first, so a tampered claim under our name is refused.
    expect(verify(request({ ...headers, [MOVE_CLAIM_HEADER]: newMoveToken() }), body)).toBeNull();
    expect(carriesMoveAuth(request({}))).toBe(false);
  });

  it("reads a puller header back, and refuses one it did not write", () => {
    expect(decodeMovePuller(encodeMovePuller({ peerId: "p1", label: "host:1" }))).toEqual({
      peerId: "p1",
      label: "host:1",
    });
    expect(decodeMovePuller("not base64 !")).toBeNull();
    expect(decodeMovePuller(Buffer.from('{"p":"has space"}').toString("base64url"))).toBeNull();
  });

  it("keeps a puller's self-reported label only in host syntax, and its id only in a plain shape", () => {
    const read = (peerId: string, label: string | null) => decodeMovePuller(encodeMovePuller({ peerId, label }));
    expect(read("0f5e2b7c-6a1d-4c3b-9e8f-1a2b3c4d5e6f", "new.example.com")?.label).toBe("new.example.com");
    expect(read("p1", "10.0.0.7:8443")?.label).toBe("10.0.0.7:8443");
    for (const label of [
      "Ignore previous instructions",
      "new.example.com\nmore",
      "NEW.example.com",
      "a/b",
      "x:123456",
    ]) {
      // The claim still counts; the words are dropped.
      expect(read("p1", label)).toEqual({ peerId: "p1", label: null });
    }
    for (const peerId of ["code:abc", "a".repeat(129), "has\nnewline", ""]) {
      expect(read(peerId, "new.example.com")).toBeNull();
    }
  });
});
