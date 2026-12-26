import { describe, expect, it } from "vitest";
import {
  APNS_RELAY_DEVICE_ID_HEADER,
  APNS_RELAY_SIGNATURE_HEADER,
  APNS_RELAY_SIGNED_AT_HEADER,
  ROUTING_SURFACE_HEADER,
  SESSION_KEY_HEADER,
  TRANSPORT_HEADER,
  WIRE_HEADER_NAMES,
  WIRE_HEADER_PREFIX,
  canonicalWireHeaderName,
  isWireHeaderName,
  pickWireHeaders,
  readWireHeader,
} from "./wire-headers.js";

/**
 * The table is only worth its place if it is the whole population of our wire
 * names, and every reader resolves through it.
 */

const readerFor = (headers: Record<string, string | string[] | undefined>) => {
  return (name: string) => headers[name];
};

describe("the header table", () => {
  it("registers every header this build reads or emits", () => {
    // A row removed is a reader that stops accepting a name somebody is still
    // sending, so the population is pinned rather than counted.
    expect(WIRE_HEADER_NAMES).toEqual([
      "x-player-one-agent-id",
      "x-player-one-agent",
      "x-player-one-session-key",
      "x-player-one-message-channel",
      "x-player-one-account-id",
      "x-player-one-message-to",
      "x-player-one-thread-id",
      "x-player-one-transport",
      "x-player-one-token",
      "x-player-one-password",
      "x-player-one-requester-session-key",
      "x-player-one-idempotency-key",
      "x-player-one-voice-model",
      "x-player-one-voice-model-provider",
      "x-player-one-voice-resume",
      "x-player-one-voice-resume-heard",
      "x-player-one-voice-camera",
      "x-player-one-voice-tunnel-request",
      "x-player-one-routing-surface",
      "x-player-one-harness-session",
      "x-player-one-harness-run",
      "x-player-one-harness-scenario",
      "x-player-one-harness-cooldown-until",
      "x-player-one-vault-import-capability",
      "x-player-one-vault-runtime-identity",
      "x-player-one-post-token",
      "x-player-one-proxy-unsupported",
      "x-player-one-email-token",
      "x-player-one-a2a-content-version",
      "x-player-one-a2a-content-sha256",
      "x-player-one-a2a-chunk-bytes",
      "x-player-one-a2a-refusal",
      "x-player-one-move-auth",
      "x-player-one-move-claim",
      "x-player-one-move-puller",
    ]);
  });

  it("names nothing twice, all lower-case, all inside the family the filters act on", () => {
    expect(new Set(WIRE_HEADER_NAMES).size).toBe(WIRE_HEADER_NAMES.length);
    for (const name of WIRE_HEADER_NAMES) {
      expect(name, name).toBe(name.toLowerCase());
      expect(isWireHeaderName(name), name).toBe(true);
    }
  });
});

describe("isWireHeaderName", () => {
  it("takes the prefix and is case-insensitive, as HTTP header names are", () => {
    expect(WIRE_HEADER_PREFIX).toBe("x-player-one-");
    expect(isWireHeaderName("X-Player-One-Session-Key")).toBe(true);
  });

  it("leaves alone the headers that merely start similarly", () => {
    expect(isWireHeaderName("x-playerfoo")).toBe(false);
    expect(isWireHeaderName("authorization")).toBe(false);
    expect(isWireHeaderName("x-synology-token")).toBe(false);
    expect(isWireHeaderName("application/x-player-one-sidebar-folder")).toBe(false);
    expect(isWireHeaderName("x-easyfoo")).toBe(false);
    expect(isWireHeaderName("x-openclawish")).toBe(false);
  });

  it("takes the prefixes a caller from before the rename sends as the family too (ruling 45)", () => {
    // Literal on purpose: what an older voice-bot and hook script put on the
    // wire. The readers fall back to these, so a filter that missed them
    // would let a public caller inject routing under the old name.
    expect(isWireHeaderName("x-easy-session-key")).toBe(true);
    expect(isWireHeaderName("X-OpenClaw-Agent-Id")).toBe(true);
    expect(isWireHeaderName("x-easy-routing-surface")).toBe(true);
  });

  it("does not take the APNs relay's names as ours, though they share an old prefix", () => {
    for (const name of [APNS_RELAY_DEVICE_ID_HEADER, APNS_RELAY_SIGNATURE_HEADER, APNS_RELAY_SIGNED_AT_HEADER]) {
      expect(isWireHeaderName(name), name).toBe(false);
      expect(canonicalWireHeaderName(name), name).toBeUndefined();
    }
  });
});

describe("canonicalWireHeaderName", () => {
  it("answers our spelling for any spelling of one of our names", () => {
    expect(canonicalWireHeaderName("X-Player-One-Session-Key")).toBe(SESSION_KEY_HEADER);
    expect(canonicalWireHeaderName("x-easy-session-key")).toBe(SESSION_KEY_HEADER);
    expect(canonicalWireHeaderName("X-OpenClaw-Session-Key")).toBe(SESSION_KEY_HEADER);
    expect(canonicalWireHeaderName("authorization")).toBeUndefined();
  });
});

describe("pickWireHeaders", () => {
  it("passes on the family under our spelling and nothing else", () => {
    expect(
      pickWireHeaders({
        "x-easy-session-key": "agent:main:voice:1",
        "X-OpenClaw-Transport": " voice ",
        cookie: "must-not-travel",
        authorization: "Bearer forged",
        [APNS_RELAY_SIGNATURE_HEADER]: "not ours",
      }),
    ).toEqual({ [SESSION_KEY_HEADER]: "agent:main:voice:1", [TRANSPORT_HEADER]: "voice" });
  });

  it("prefers our spelling, then the old prefixes in order, whatever order they arrive in", () => {
    expect(
      pickWireHeaders({
        "x-openclaw-session-key": "older",
        "x-easy-session-key": "old",
        [SESSION_KEY_HEADER]: "new",
        "x-openclaw-transport": "older",
        "x-easy-transport": "old",
      }),
    ).toEqual({ [SESSION_KEY_HEADER]: "new", [TRANSPORT_HEADER]: "old" });
  });

  it("drops a blank value rather than letting it shadow a real twin", () => {
    expect(pickWireHeaders({ [ROUTING_SURFACE_HEADER]: " ", "x-easy-routing-surface": "voice" })).toEqual({
      [ROUTING_SURFACE_HEADER]: "voice",
    });
    expect(pickWireHeaders({ [TRANSPORT_HEADER]: "" })).toEqual({});
  });
});

describe("readWireHeader", () => {
  it("resolves a header by its name", () => {
    for (const name of WIRE_HEADER_NAMES) {
      expect(readWireHeader(readerFor({ [name]: "value" }), name)).toBe("value");
    }
  });

  it("trims, takes the first of a repeated header, and answers undefined for absent or blank", () => {
    // A blank header is not a choice; treating it as one would let an empty
    // `x-player-one-transport` void a voice call's continuation spanning.
    expect(readWireHeader(readerFor({ [TRANSPORT_HEADER]: "  voice " }), TRANSPORT_HEADER)).toBe("voice");
    expect(readWireHeader(readerFor({ [TRANSPORT_HEADER]: ["voice", "api"] }), TRANSPORT_HEADER)).toBe("voice");
    expect(readWireHeader(readerFor({}), TRANSPORT_HEADER)).toBeUndefined();
    expect(readWireHeader(readerFor({ [TRANSPORT_HEADER]: "" }), TRANSPORT_HEADER)).toBeUndefined();
    expect(readWireHeader(readerFor({ [TRANSPORT_HEADER]: "   " }), TRANSPORT_HEADER)).toBeUndefined();
  });

  it("does not answer from a neighbouring header", () => {
    expect(readWireHeader(readerFor({ [SESSION_KEY_HEADER]: "value" }), TRANSPORT_HEADER)).toBeUndefined();
  });

  it("reads a caller configured before the rename under its old prefix, ours first (ruling 45)", () => {
    // Literal on purpose: the names an older hook script or webhook sends.
    expect(readWireHeader(readerFor({ "x-easy-session-key": "s-old" }), SESSION_KEY_HEADER)).toBe("s-old");
    expect(readWireHeader(readerFor({ "x-openclaw-session-key": "s-older" }), SESSION_KEY_HEADER)).toBe("s-older");
    expect(
      readWireHeader(readerFor({ [SESSION_KEY_HEADER]: "s-new", "x-easy-session-key": "s-old" }), SESSION_KEY_HEADER),
    ).toBe("s-new");
    expect(readWireHeader(readerFor({ "x-easy-session-key": "  " }), SESSION_KEY_HEADER)).toBeUndefined();
    // A name outside our family has no older spelling to fall back to.
    expect(readWireHeader(readerFor({ "x-easy-authorization": "t" }), "authorization")).toBeUndefined();
  });
});
