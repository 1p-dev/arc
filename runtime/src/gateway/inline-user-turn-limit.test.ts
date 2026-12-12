import { describe, expect, it } from "vitest";
import {
  INLINE_USER_TURN_LIMIT_BYTES,
  extractInlineUserTextForLimit,
  formatAgentInlineUserTurnRejection,
  formatInlineUserTurnRejection,
  getInlineUserTurnRejection,
} from "./inline-user-turn-limit.js";

describe("inline user-turn limit", () => {
  it("accepts the exact 30 KiB UTF-8 boundary and rejects one byte more", () => {
    expect(getInlineUserTurnRejection("a".repeat(INLINE_USER_TURN_LIMIT_BYTES))).toBeNull();
    expect(getInlineUserTurnRejection("a".repeat(INLINE_USER_TURN_LIMIT_BYTES + 1))).toEqual({
      attemptedBytes: INLINE_USER_TURN_LIMIT_BYTES + 1,
      limitBytes: INLINE_USER_TURN_LIMIT_BYTES,
    });
  });

  it("counts UTF-8 bytes rather than JavaScript characters", () => {
    const text = "€".repeat(10_241);
    expect(text.length).toBeLessThan(INLINE_USER_TURN_LIMIT_BYTES);
    expect(getInlineUserTurnRejection(text)).toEqual({
      attemptedBytes: 30_723,
      limitBytes: INLINE_USER_TURN_LIMIT_BYTES,
    });
  });

  it("excludes validated attachment manifests from session-input inline text", () => {
    const inlineText = "a".repeat(INLINE_USER_TURN_LIMIT_BYTES);
    const manifest = `<chat-attachments>${JSON.stringify([
      {
        workspaceId: "workspace-1",
        path: "uploads/large-paste.txt",
        fileName: "pasted-text.txt",
        mimeType: "text/plain",
        size: 500_000,
      },
    ])}</chat-attachments>`;

    expect(extractInlineUserTextForLimit(`${inlineText}\n\n${manifest}`)).toBe(inlineText);
    expect(
      getInlineUserTurnRejection(`${inlineText}\n\n${manifest}`, {
        stripAttachmentManifests: true,
      }),
    ).toBeNull();
  });

  it("does not let malformed manifest tags hide oversized inline text", () => {
    const disguised = `<chat-attachments>${"secret".repeat(6_000)}</chat-attachments>`;
    expect(getInlineUserTurnRejection(disguised, { stripAttachmentManifests: true })).toMatchObject({
      attemptedBytes: Buffer.byteLength(disguised, "utf8"),
    });
  });

  it("formats only byte counts, the limit and attachment guidance", () => {
    const rejectedText = "private-rejected-body";
    const formatted = formatInlineUserTurnRejection({
      attemptedBytes: 30_721,
      limitBytes: INLINE_USER_TURN_LIMIT_BYTES,
    });

    expect(formatted).toContain("30721 UTF-8 bytes");
    expect(formatted).toContain("30720 bytes");
    expect(formatted).toContain("pasted-text attachment");
    expect(formatted).not.toContain(rejectedText);
  });

  it("formats agent/harness refusals with exact overage and a file/PR fallback, never composer instructions", () => {
    const formatted = formatAgentInlineUserTurnRejection({
      attemptedBytes: 40_960,
      limitBytes: 30_690,
    });

    expect(formatted).toContain("40960 UTF-8 bytes");
    expect(formatted).toContain("10270 bytes over");
    expect(formatted).toContain("30690-byte limit");
    expect(formatted).toContain("workspace file");
    expect(formatted).toContain("PR/issue comment");
    expect(formatted.toLowerCase()).not.toContain("composer");
  });
});
