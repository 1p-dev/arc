import { describe, expect, it } from "vitest";
import { titleTextFromMessage } from "../../plugin/src/session-index.js";

const MANIFEST = '<chat-attachments>[{"workspaceId":"e8151e04","path":"attachments/2026/aug/11/image.png","fileName":"image.png","mimeType":"image/png","size":24848}]</chat-attachments>';

describe("titleTextFromMessage", () => {
  it("keeps the words when a message has both text and attachments", () => {
    expect(titleTextFromMessage(`look at this\n\n${MANIFEST}`)).toBe("look at this");
  });

  it("names an attachment-only message rather than titling it with transport", () => {
    // Sending an image with no words is the ordinary case now that attachments
    // travel as references, so this must not fall through to an empty title.
    expect(titleTextFromMessage(MANIFEST)).toBe("Attached file");
  });

  it("strips a manifest whose closing tag was cut off by truncation", () => {
    // The stored title is truncated, which severed the closing tag and left
    // every downstream strip unable to match it. That is what put
    // `<chat-attachments>[{"workspaceId":"8b3...` in the sidebar.
    const truncated = MANIFEST.slice(0, 60);
    expect(titleTextFromMessage(`hello\n\n${truncated}`)).toBe("hello");
    expect(titleTextFromMessage(truncated)).toBe("Attached file");
  });

  it("leaves an ordinary message untouched", () => {
    expect(titleTextFromMessage("just a normal message")).toBe("just a normal message");
  });

  it("returns empty for text that has nothing to title from", () => {
    expect(titleTextFromMessage("   ")).toBe("");
  });
});
