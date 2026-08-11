import { describe, expect, it } from "vitest";
import { toGatewayAttachment } from "./gateway-attachment";

describe("toGatewayAttachment", () => {
  it("keeps origin on a recording reference", () => {
    // Dropping this field made the gateway read a voice note as paperclip
    // audio, which is deliberately not transcribed. The recording was then
    // delivered as a silent .webm with no error, because nothing had failed.
    expect(
      toGatewayAttachment({
        mimeType: "audio/webm;codecs=opus",
        fileName: "recording-2026-08-11T12-37-54-066Z.webm",
        workspaceId: "e8151e04-a27f-4abb-aa7f-a253b0e27170",
        path: "attachments/2026/aug/11/recording-2026-08-11T12-37-54-066Z.webm",
        size: 104933,
        origin: "voice-recorder",
      }),
    ).toEqual({
      mimeType: "audio/webm;codecs=opus",
      fileName: "recording-2026-08-11T12-37-54-066Z.webm",
      workspaceId: "e8151e04-a27f-4abb-aa7f-a253b0e27170",
      path: "attachments/2026/aug/11/recording-2026-08-11T12-37-54-066Z.webm",
      size: 104933,
      origin: "voice-recorder",
    });
  });

  it("omits origin when the file has none", () => {
    // Paperclip audio must stay untranscribed, so absence has to remain
    // absence rather than becoming an empty value the gateway might read.
    const result = toGatewayAttachment({
      mimeType: "audio/mpeg",
      fileName: "interview.mp3",
      workspaceId: "e8151e04",
      path: "uploads/interview.mp3",
      size: 4096,
    });
    expect(result).not.toHaveProperty("origin");
  });

  it("sends inline bytes as bytes", () => {
    expect(
      toGatewayAttachment({
        mimeType: "image/png",
        content: "aGVsbG8=",
        fileName: "shot.png",
      }),
    ).toEqual({ mimeType: "image/png", content: "aGVsbG8=", fileName: "shot.png" });
  });

  it("carries an image reference without inventing an origin", () => {
    expect(
      toGatewayAttachment({
        mimeType: "image/png",
        fileName: "shot.png",
        workspaceId: "e8151e04",
        path: "attachments/shot.png",
        size: 24848,
      }),
    ).toEqual({
      mimeType: "image/png",
      fileName: "shot.png",
      workspaceId: "e8151e04",
      path: "attachments/shot.png",
      size: 24848,
    });
  });
});
