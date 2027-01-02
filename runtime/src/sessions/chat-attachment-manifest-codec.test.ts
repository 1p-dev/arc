import { describe, expect, it } from "vitest";
import {
  appendAttachmentManifestToText,
  displayTextWithoutAttachmentManifests,
  stripValidAttachmentManifests,
} from "./chat-attachment-manifest-codec.js";

const REPORT_REF = {
  workspaceId: "ws-main",
  path: "uploads/report.pdf",
  fileName: "report.pdf",
  mimeType: "application/pdf",
  size: 2048,
};

describe("stripValidAttachmentManifests / displayTextWithoutAttachmentManifests", () => {
  it("strips a valid attachment manifest and falls back to Attached file when no prose remains", () => {
    const fileOnly = appendAttachmentManifestToText("", [REPORT_REF]);
    expect(stripValidAttachmentManifests(fileOnly)).toEqual({ text: "", stripped: true });
    expect(displayTextWithoutAttachmentManifests(fileOnly)).toBe("Attached file");

    const wordsAndFile = appendAttachmentManifestToText("Line one\nLine two", [REPORT_REF]);
    expect(stripValidAttachmentManifests(wordsAndFile)).toEqual({ text: "Line one\nLine two", stripped: true });
    expect(displayTextWithoutAttachmentManifests(wordsAndFile)).toBe("Line one\nLine two");
  });

  it("keeps literal prose mentioning <chat-attachments> untouched when no valid manifest is present", () => {
    const unclosed = "Why did <chat-attachments> appear in my chat?";
    const nonJson = "Example: <chat-attachments>not a manifest</chat-attachments> stays here.";
    const emptyArray = "Literal <chat-attachments>[]</chat-attachments> block.";
    const invalidEntry = 'Literal <chat-attachments>[{"workspaceId":"ws-1"}]</chat-attachments> block.';

    for (const sample of [unclosed, nonJson, emptyArray, invalidEntry]) {
      expect(stripValidAttachmentManifests(sample)).toEqual({ text: sample, stripped: false });
      expect(displayTextWithoutAttachmentManifests(sample)).toBe(sample);
    }
  });

  it("strips only the valid trailing manifest when the person's prose also mentions <chat-attachments>", () => {
    const unclosedPlusReal = appendAttachmentManifestToText("Why did <chat-attachments> appear?", [REPORT_REF]);
    expect(displayTextWithoutAttachmentManifests(unclosedPlusReal)).toBe("Why did <chat-attachments> appear?");

    const literalPairPlusReal = appendAttachmentManifestToText(
      "Look at <chat-attachments>demo</chat-attachments> in this screenshot.",
      [REPORT_REF],
    );
    expect(displayTextWithoutAttachmentManifests(literalPairPlusReal)).toBe(
      "Look at <chat-attachments>demo</chat-attachments> in this screenshot.",
    );
  });
});
