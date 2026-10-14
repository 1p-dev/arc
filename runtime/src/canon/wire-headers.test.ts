import { describe, expect, it } from "vitest";
import {
  SESSION_KEY_HEADER,
  TRANSPORT_HEADER,
  WIRE_HEADER_NAMES,
  WIRE_HEADER_PREFIX,
  isWireHeaderName,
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
