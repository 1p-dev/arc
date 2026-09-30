import { describe, expect, it } from "vitest";
import {
  APNS_RELAY_DEVICE_ID_HEADER,
  APNS_RELAY_SIGNATURE_HEADER,
  APNS_RELAY_SIGNED_AT_HEADER,
  EASY_ONLY_WIRE_HEADERS,
  SESSION_KEY_HEADER,
  TRANSPORT_HEADER,
  WIRE_HEADER_PAIRS,
  WIRE_HEADER_PREFIXES,
  type WireHeaderPair,
  isWireHeaderName,
  readWireHeader,
} from "./wire-headers.js";

/**
 * The table is only worth its place if every row is a genuine pair and every
 * reader resolves both halves of it. These are the two things a hand-written
 * pairing kept getting wrong: a spelling with no twin, and a reader that took
 * one half.
 */

const readerFor = (headers: Record<string, string | string[] | undefined>) => {
  return (name: string) => headers[name];
};

describe("the pair table", () => {
  it("registers every header this build reads or emits", () => {
    // A row removed is a reader that stops accepting a spelling somebody is
    // still sending, so the population is pinned rather than counted.
    expect(WIRE_HEADER_PAIRS.map((pair) => pair.easy)).toEqual([
      "x-easy-agent-id",
      "x-easy-agent",
      "x-easy-session-key",
      "x-easy-message-channel",
      "x-easy-account-id",
      "x-easy-message-to",
      "x-easy-thread-id",
      "x-easy-transport",
      "x-easy-token",
      "x-easy-password",
      "x-easy-requester-session-key",
      "x-easy-idempotency-key",
      "x-easy-voice-model",
      "x-easy-voice-model-provider",
      "x-easy-gateway-device-id",
      "x-easy-gateway-signature",
      "x-easy-gateway-signed-at-ms",
    ]);
  });

  it("pairs each row on ONE suffix, in the two prefixes and no others", () => {
    for (const pair of WIRE_HEADER_PAIRS) {
      expect(pair.easy.startsWith("x-easy-"), pair.easy).toBe(true);
      expect(pair.legacy.startsWith("x-openclaw-"), pair.legacy).toBe(true);
      // The rename is a prefix swap. A row whose halves differ anywhere else
      // is two headers wearing one name.
      expect(pair.easy.slice("x-easy-".length)).toBe(pair.legacy.slice("x-openclaw-".length));
      expect(pair.easy).toBe(pair.easy.toLowerCase());
      expect(pair.legacy).toBe(pair.legacy.toLowerCase());
    }
  });

  it("names nothing twice, across the pairs and the born-Easy names alike", () => {
    const every = [...WIRE_HEADER_PAIRS.flatMap((pair) => [pair.easy, pair.legacy]), ...EASY_ONLY_WIRE_HEADERS];
    expect(new Set(every).size).toBe(every.length);
  });

  it("keeps every registered name inside the family the filters act on", () => {
    for (const pair of WIRE_HEADER_PAIRS) {
      expect(isWireHeaderName(pair.easy), pair.easy).toBe(true);
      expect(isWireHeaderName(pair.legacy), pair.legacy).toBe(true);
    }
    for (const name of EASY_ONLY_WIRE_HEADERS) {
      expect(isWireHeaderName(name), name).toBe(true);
    }
  });

  it("registers the born-Easy names, which have no twin to pair", () => {
    expect(EASY_ONLY_WIRE_HEADERS).toEqual([
      "x-easy-routing-surface",
      "x-easy-harness-session",
      "x-easy-harness-run",
      "x-easy-harness-scenario",
      "x-easy-harness-cooldown-until",
      "x-easy-vault-import-capability",
      "x-easy-vault-runtime-identity",
      "x-easy-post-token",
      "x-easy-proxy-unsupported",
      "x-easy-email-token",
      "x-easy-a2a-content-version",
      "x-easy-a2a-content-sha256",
      "x-easy-a2a-chunk-bytes",
      "x-easy-a2a-refusal",
      "x-easy-move-auth",
      "x-easy-move-claim",
      "x-easy-move-puller",
    ]);
    const legacyTwins = EASY_ONLY_WIRE_HEADERS.map((name) => name.replace("x-easy-", "x-openclaw-"));
    const registered = new Set(WIRE_HEADER_PAIRS.map((pair) => pair.legacy));
    for (const twin of legacyTwins) {
      expect(registered.has(twin), twin).toBe(false);
    }
  });

  it("emits the APNs relay names in the legacy spelling, deliberately", () => {
    // The reader is a separate deployed service outside this repository. The
    // Easy names are reserved so both ends can be flipped together; until then
    // the emitter must keep sending the spelling the relay knows, and this is
    // the assertion that makes a "helpful" flip fail here rather than in prod.
    expect([
      APNS_RELAY_DEVICE_ID_HEADER.legacy,
      APNS_RELAY_SIGNATURE_HEADER.legacy,
      APNS_RELAY_SIGNED_AT_HEADER.legacy,
    ]).toEqual(["x-openclaw-gateway-device-id", "x-openclaw-gateway-signature", "x-openclaw-gateway-signed-at-ms"]);
  });
});

describe("isWireHeaderName", () => {
  it("takes both prefixes and is case-insensitive, as HTTP header names are", () => {
    expect(WIRE_HEADER_PREFIXES).toEqual(["x-easy-", "x-openclaw-"]);
    expect(isWireHeaderName("X-Easy-Session-Key")).toBe(true);
    expect(isWireHeaderName("X-OpenClaw-Session-Key")).toBe(true);
  });

  it("leaves alone the headers that merely start similarly", () => {
    expect(isWireHeaderName("x-easyfoo")).toBe(false);
    expect(isWireHeaderName("authorization")).toBe(false);
    expect(isWireHeaderName("x-synology-token")).toBe(false);
    expect(isWireHeaderName("application/x-easy-sidebar-folder")).toBe(false);
  });
});

describe("readWireHeader", () => {
  it("resolves either spelling on its own", () => {
    for (const pair of WIRE_HEADER_PAIRS) {
      expect(readWireHeader(readerFor({ [pair.easy]: "value" }), pair)).toBe("value");
      expect(readWireHeader(readerFor({ [pair.legacy]: "value" }), pair)).toBe("value");
    }
  });

  it("lets Easy win when a caller sends both", () => {
    const read = readerFor({
      [SESSION_KEY_HEADER.easy]: "agent:main:easy",
      [SESSION_KEY_HEADER.legacy]: "agent:main:legacy",
    });
    expect(readWireHeader(read, SESSION_KEY_HEADER)).toBe("agent:main:easy");
  });

  it("falls through a blank Easy value to the legacy twin", () => {
    // A blank header is not a choice; treating it as one would let an empty
    // `x-easy-transport` void a voice call's continuation spanning.
    const read = readerFor({
      [TRANSPORT_HEADER.easy]: "   ",
      [TRANSPORT_HEADER.legacy]: "voice",
    });
    expect(readWireHeader(read, TRANSPORT_HEADER)).toBe("voice");
  });

  it("trims, takes the first of a repeated header, and answers undefined for absent", () => {
    expect(readWireHeader(readerFor({ [TRANSPORT_HEADER.easy]: "  voice " }), TRANSPORT_HEADER)).toBe("voice");
    expect(readWireHeader(readerFor({ [TRANSPORT_HEADER.legacy]: ["voice", "api"] }), TRANSPORT_HEADER)).toBe("voice");
    expect(readWireHeader(readerFor({}), TRANSPORT_HEADER)).toBeUndefined();
    expect(readWireHeader(readerFor({ [TRANSPORT_HEADER.easy]: "" }), TRANSPORT_HEADER)).toBeUndefined();
  });

  it("does not answer from a neighbouring pair", () => {
    const other: WireHeaderPair = SESSION_KEY_HEADER;
    expect(readWireHeader(readerFor({ [other.easy]: "value" }), TRANSPORT_HEADER)).toBeUndefined();
  });
});
