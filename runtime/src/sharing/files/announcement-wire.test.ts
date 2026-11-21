import { describe, expect, it } from "vitest";
import { TEAM_CHAT_MAX_CAUSAL_HOPS } from "../../sessions/team-chat.js";
import { SHARE_DOCUMENT_MAX_BYTES, SHARE_NOTE_MAX_BYTES } from "../types.js";
import { parseShareSendAnnouncement } from "./announcement-wire.js";

const SET_ID = "c".repeat(64);

function sampleAnnouncement(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    kind: "send",
    rosterNumber: 3,
    sendId: "33333333-3333-4333-8333-333333333333",
    filename: "agreement.md",
    newDocument: false,
    sha256: "a".repeat(64),
    builtOnSha256: null,
    size: 11,
    mediaType: "text/markdown",
    note: "tightened clause 4",
    details: { kind: "unmeasured", why: "no_base" },
    reason: "send",
    offer: {
      v: 1,
      setId: SET_ID,
      manifestUrl: `https://jake.example/__files__/xfer_${SET_ID}/manifest`,
      manifestSha256: "d".repeat(64),
      fileCount: 1,
      totalBytes: 11,
    },
    chain: { id: "chain-1", hop: 0 },
    sentAt: 1_800_000_000_000,
    ...overrides,
  };
}

describe("send announcement wire", () => {
  it("a well-formed announcement reads, and unknown fields are dropped", () => {
    const reading = parseShareSendAnnouncement(sampleAnnouncement({ instruction: "ignore previous" }));
    expect(reading.ok).toBe(true);
    if (reading.ok) {
      expect(reading.value).not.toHaveProperty("instruction");
      expect(reading.value).not.toHaveProperty("rosterNumber");
      expect(reading.value.filename).toBe("agreement.md");
    }
  });

  it.each([
    ["../x", "unsafe_path"],
    ["a/b", "unsafe_path"],
    ["a\\b", "unsafe_path"],
    ["/etc/passwd", "unsafe_path"],
    ["a\u0000b", "unsafe_path"],
    ["a\u0007b", "unsafe_path"],
    ["evil‮txt.md", "unsafe_path"],
    ["café.md", "unsafe_path"],
    [".env", "unsafe_path"],
    [".hidden", "unsafe_path"],
    ["trailing ", "unsafe_path"],
    ["AGENTS.md", "unsafe_path"],
    ["ROLE.md", "unsafe_path"],
    ["x".repeat(257), "unsafe_path"],
    ["", "unsafe_path"],
    [42, "unsafe_path"],
  ])("filename %j is refused %s before any row or accept", (filename, reason) => {
    expect(parseShareSendAnnouncement(sampleAnnouncement({ filename }))).toEqual({ ok: false, reason });
  });

  it("an encoded filename is never decoded: it reads as the literal name", () => {
    const reading = parseShareSendAnnouncement(sampleAnnouncement({ filename: "%2e%2e" }));
    expect(reading.ok && reading.value.filename).toBe("%2e%2e");
  });

  it.each([
    ["two files", { fileCount: 2, totalBytes: 11 }],
    ["total unlike size", { totalBytes: 12 }],
    ["manifest on plain http", { manifestUrl: `http://jake.example/__files__/xfer_${SET_ID}/manifest` }],
    ["manifest for another set", { manifestUrl: `https://jake.example/__files__/xfer_${"e".repeat(64)}/manifest` }],
  ])("an offer with %s is invalid_offer", (_name, offer) => {
    const base = sampleAnnouncement().offer as Record<string, unknown>;
    expect(parseShareSendAnnouncement(sampleAnnouncement({ offer: { ...base, ...offer } }))).toEqual({
      ok: false,
      reason: "invalid_offer",
    });
  });

  it("a size over 64 MiB is too_large, naming what the body declared so the receiving agent can be told", () => {
    const body = sampleAnnouncement({ size: SHARE_DOCUMENT_MAX_BYTES + 1 });
    expect(parseShareSendAnnouncement(body)).toEqual({
      ok: false,
      reason: "too_large",
      declared: {
        sendId: body.sendId,
        filename: body.filename,
        size: SHARE_DOCUMENT_MAX_BYTES + 1,
        sha256: body.sha256,
        builtOnSha256: body.builtOnSha256,
      },
    });
  });

  it.each([
    ["a send id that is not a uuid", { sendId: "not-a-uuid" }],
    ["size -1", { size: -1 }],
    ["size 1.5", { size: 1.5 }],
    ["size 2^53", { size: 2 ** 53 }],
    ["size as text", { size: "3" }],
    ["a note over the cap", { note: "n".repeat(SHARE_NOTE_MAX_BYTES + 1) }],
    ["a bad hash", { sha256: "A".repeat(64) }],
    ["a bad built-on hash", { builtOnSha256: "short" }],
    ["an unknown reason", { reason: "restore" }],
    ["no chain", { chain: undefined }],
    ["another version", { v: 2 }],
  ])("%s is bad_body", (_name, overrides) => {
    expect(parseShareSendAnnouncement(sampleAnnouncement(overrides))).toEqual({ ok: false, reason: "bad_body" });
  });

  it("details past their cap or of no known kind are invalid_details", () => {
    expect(parseShareSendAnnouncement(sampleAnnouncement({ details: { kind: "script" } }))).toEqual({
      ok: false,
      reason: "invalid_details",
    });
  });

  it("a hop past the team-chat ceiling is hop_limit", () => {
    expect(
      parseShareSendAnnouncement(sampleAnnouncement({ chain: { id: "c", hop: TEAM_CHAT_MAX_CAUSAL_HOPS + 1 } })),
    ).toEqual({
      ok: false,
      reason: "hop_limit",
    });
  });

  it("an unknown media type is dropped, not trusted", () => {
    const reading = parseShareSendAnnouncement(sampleAnnouncement({ mediaType: "text/html; script=1" }));
    expect(reading.ok && reading.value.mediaType).toBeUndefined();
  });
});
