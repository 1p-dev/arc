import { describe, expect, it } from "vitest";
import { a2aShareTokenFingerprint, isA2aShareTokenShape, mintA2aShareToken } from "./share-token.js";
import { a2aShareUrl, parseA2aShareUrl } from "./pairing/peer-client.js";

describe("the share token", () => {
  it("is 256 bits of base64url, and a fresh one every time", () => {
    const one = mintA2aShareToken();
    const two = mintA2aShareToken();
    // 32 bytes, base64url, no padding.
    expect(one).toHaveLength(43);
    expect(Buffer.from(one, "base64url")).toHaveLength(32);
    expect(one).not.toBe(two);
    expect(isA2aShareTokenShape(one)).toBe(true);
  });

  it("measures its own entropy, so a weakened mint cannot land quietly", () => {
    // THE CLAIM THIS FILE EXISTS TO PIN. A token replaced an agent id precisely
    // because the id was a guessable word; an implementation that quietly
    // shortened it, or derived it from something, would take that back without
    // failing anything else. Two hundred tokens, all distinct, and the union of
    // their bytes covering most of the space is not a proof of randomness and
    // is not meant to be -- it is the cheap check that catches a constant, a
    // counter, a truncation or a derivation from the publication id.
    const minted = Array.from({ length: 200 }, () => mintA2aShareToken());
    expect(new Set(minted).size).toBe(200);
    const bytes = new Set<number>();
    for (const token of minted) {
      for (const byte of Buffer.from(token, "base64url")) {
        bytes.add(byte);
      }
    }
    expect(bytes.size).toBeGreaterThan(200);
  });

  it("refuses anything that is not the shape of one", () => {
    expect(isA2aShareTokenShape("")).toBe(false);
    expect(isA2aShareTokenShape("short")).toBe(false);
    expect(isA2aShareTokenShape(`${mintA2aShareToken()}x`)).toBe(false);
    // base64 with padding and the two characters base64url does not use.
    expect(isA2aShareTokenShape(`${"a".repeat(42)}=`)).toBe(false);
    expect(isA2aShareTokenShape(`${"a".repeat(42)}+`)).toBe(false);
    expect(isA2aShareTokenShape(`${"a".repeat(42)}/`)).toBe(false);
    expect(isA2aShareTokenShape(undefined)).toBe(false);
    expect(isA2aShareTokenShape(42)).toBe(false);
  });

  it("names a token without being able to give it back", () => {
    const token = mintA2aShareToken();
    const fingerprint = a2aShareTokenFingerprint(token);
    // Short enough for a log line, and the token is not in it: this is what
    // goes into a journal and a map key, because a secret in either hands the
    // link to whoever can read them.
    expect(fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(fingerprint).not.toContain(token.slice(0, 8));
    expect(a2aShareTokenFingerprint(token)).toBe(fingerprint);
    expect(a2aShareTokenFingerprint(mintA2aShareToken())).not.toBe(fingerprint);
  });

});

describe("the share URL the token goes in", () => {
  it("round-trips through the link a person pastes", () => {
    const token = mintA2aShareToken();
    const url = a2aShareUrl({ origin: "https://acme.example", shareToken: token });
    expect(url).toBe(`https://acme.example/__a2a__/share/${token}`);
    expect(parseA2aShareUrl(url)).toEqual({ origin: "https://acme.example", shareToken: token });
  });

  it("tolerates what a person actually pastes", () => {
    const token = mintA2aShareToken();
    const expected = { origin: "https://acme.example", shareToken: token };
    expect(parseA2aShareUrl(`  https://acme.example/__a2a__/share/${token}  `)).toEqual(expected);
    expect(parseA2aShareUrl(`https://acme.example/__a2a__/share/${token}/`)).toEqual(expected);
    expect(parseA2aShareUrl(`https://acme.example/__a2a__/share/${token}?utm=x`)).toEqual(expected);
    // The picture path, which a browser may have been left on.
    expect(parseA2aShareUrl(`https://acme.example/__a2a__/share/${token}/picture`)).toEqual(expected);
    // Default ports are dropped and the host is lower-cased, so two spellings
    // of one instance reach one row.
    expect(parseA2aShareUrl(`https://ACME.example:443/__a2a__/share/${token}`)).toEqual(expected);
  });

  it("answers null for a malformed percent escape rather than throwing", () => {
    // `decodeURIComponent("%zz")` throws a URIError, and this parser is called
    // from `a2a.share.preview`, from `a2a.pair.request` and from the management
    // tool's `request` action -- so an unguarded throw came out of the RPC as
    // "URI malformed" instead of `bad_url`. A half-encoded paste is ordinary
    // when a link arrives through a chat app.
    expect(parseA2aShareUrl("https://acme.example/__a2a__/share/%zz")).toBeNull();
    expect(parseA2aShareUrl("https://acme.example/__a2a__/share/%E0%A4%A")).toBeNull();
    // The control: a WELL-FORMED escape still decodes, so this refuses the
    // malformed input rather than all encoded input.
    expect(parseA2aShareUrl("https://acme.example/__a2a__/share/a%2Db")).toEqual({
      origin: "https://acme.example",
      shareToken: "a-b",
    });
  });

  it("does not read a protocol endpoint as a share link", () => {
    // The two paths are different things: one is a link a person is sent, the
    // other is where JSON-RPC goes once there is a grant. A paste of the
    // second must not be treated as the first, or a pairing would start
    // against a token that is really an agent id.
    expect(parseA2aShareUrl("https://acme.example/__a2a__/agent/researcher")).toBeNull();
    expect(parseA2aShareUrl("https://acme.example/__a2a__/share")).toBeNull();
    expect(parseA2aShareUrl("https://acme.example/")).toBeNull();
    expect(parseA2aShareUrl("not a url")).toBeNull();
    expect(parseA2aShareUrl("ftp://acme.example/__a2a__/share/x")).toBeNull();
  });

  it("does not check the token's shape, so a mistyped one is the other side's answer", () => {
    // Deliberate. Refusing a malformed token locally is something only this
    // side would know, and the difference between "that is not a token" and
    // "that token names nothing" is the beginning of an oracle. It goes to the
    // other instance and comes back as the neutral card.
    expect(parseA2aShareUrl("https://acme.example/__a2a__/share/not-a-real-token")).toEqual({
      origin: "https://acme.example",
      shareToken: "not-a-real-token",
    });
  });
});
