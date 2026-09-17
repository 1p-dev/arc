import { describe, expect, it } from "vitest";
import { rebuildManifestRowContent } from "@/lib/chat-attachment-row";
import type { ChatContentBlock } from "@/lib/message-converter";

const MANIFEST =
  '<chat-attachments>[{"workspaceId":"ws","path":"media/generated/shot-1.png","fileName":"shot-1.png","mimeType":"image/png","size":10}]</chat-attachments>';

const shot: ChatContentBlock = { type: "image", url: "https://signed.example/shot-1.png" } as ChatContentBlock;

describe("a row rebuilt from its attachment manifest", () => {
  it("keeps the tool call and the thinking of a screenshot step, in place", () => {
    // The shape of every capture step in a browser-driving reply. Rebuilding it
    // as [text, ...media] dropped the other two blocks, so the step never
    // reached the card or the progress log (chat image remount lane, 2026-09-17).
    const content = [
      { type: "thinking", thinking: "the page should have loaded" },
      { type: "text", text: `Taking a look at the page.\n\n${MANIFEST}` },
      { type: "toolCall", id: "call-1", name: "oc_nodes", arguments: { action: "screen_capture" } },
    ] as unknown as ChatContentBlock[];

    const next = rebuildManifestRowContent(content, [shot]);

    expect(next.map((block) => block.type)).toEqual(["thinking", "text", "toolCall", "image"]);
    expect(next[1]).toMatchObject({ type: "text", text: "Taking a look at the page." });
    expect(next[2]).toBe(content[2]);
    expect(next[3]).toBe(shot);
  });

  it("drops a text block that held nothing but the manifest, and inline media the manifest replaces", () => {
    const content = [
      { type: "text", text: MANIFEST },
      { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
      { type: "toolCall", id: "call-2", name: "image_generate", arguments: {} },
    ] as unknown as ChatContentBlock[];

    const next = rebuildManifestRowContent(content, [shot]);

    // One picture, the manifest's: an older row that inlined it too must not show it twice.
    expect(next.map((block) => block.type)).toEqual(["toolCall", "image"]);
    expect(next[1]).toBe(shot);
  });

  it("handles a plain string row as it always did", () => {
    expect(rebuildManifestRowContent(`See attached.\n${MANIFEST}`, [shot])).toEqual([
      { type: "text", text: "See attached." },
      shot,
    ]);
    expect(rebuildManifestRowContent(MANIFEST, [])).toEqual([]);
  });
});
