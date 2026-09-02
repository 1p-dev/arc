import { describe, expect, it } from "vitest";
import { EmbeddedBlockChunker } from "./pi-embedded-block-chunker.js";

/**
 * Every emitted chunk must be valid Markdown on its own.
 *
 * The forced split at maxChars is allowed to land inside fence CONTENT: the
 * chunker closes the fence at the break and reopens it on the next chunk. It is
 * NOT allowed to land inside a fence MARKER, which tears the ``` in half and
 * emits a chunk with an odd number of markers -- an unterminated code block in
 * the chat UI.
 *
 * This is a property test rather than a couple of examples because the defect is
 * alignment-dependent: with maxChars 30 it appeared only at content lengths 80
 * and 81, while 75, 78, 79, 82 and 85 were clean. Picking examples by hand is
 * exactly how it survived.
 */

function chunk(text: string, maxChars: number, minChars = 1): string[] {
  const chunker = new EmbeddedBlockChunker({ minChars, maxChars });
  chunker.append(text);
  const emitted: string[] = [];
  chunker.drain({ force: true, emit: (value) => emitted.push(value) });
  return emitted;
}

function markerCount(value: string): number {
  return (value.match(/```/g) ?? []).length;
}

describe("block chunker fence integrity", () => {
  it("never tears a fence marker across chunks, at any content length", () => {
    const unbalanced: Array<{ length: number; chunk: string }> = [];
    for (let length = 40; length <= 160; length += 1) {
      const text = `\`\`\`txt\n${"x".repeat(length)}\n\`\`\``;
      for (const emitted of chunk(text, 30)) {
        if (markerCount(emitted) % 2 !== 0) {
          unbalanced.push({ length, chunk: emitted });
        }
      }
    }
    expect(unbalanced).toEqual([]);
  });

  it("keeps the previously torn lengths balanced", () => {
    // 80 and 81 emitted "```txt\n`" and "```txt\n``" before the marker clamp.
    for (const length of [80, 81]) {
      const chunks = chunk(`\`\`\`txt\n${"x".repeat(length)}\n\`\`\``, 30);
      expect(chunks.every((value) => markerCount(value) % 2 === 0)).toBe(true);
      expect(chunks.some((value) => /```txt\n`{1,2}$/.test(value))).toBe(false);
    }
  });

  it("still splits long fenced blocks rather than emitting one chunk", () => {
    // The clamp must not defeat chunking: a long block still comes out in
    // pieces, each one a complete fenced block.
    const chunks = chunk(`\`\`\`txt\n${"x".repeat(200)}\n\`\`\``, 30);
    expect(chunks.length).toBeGreaterThan(1);
    for (const value of chunks) {
      expect(markerCount(value) % 2).toBe(0);
    }
  });

  it("preserves the fenced content across the split", () => {
    const content = "x".repeat(80);
    const chunks = chunk(`\`\`\`txt\n${content}\n\`\`\``, 30);
    const recovered = chunks
      .join("\n")
      .split("\n")
      .filter((line) => !/^ {0,3}```/.test(line))
      .join("");
    expect(recovered).toBe(content);
  });

  it("leaves tilde fences intact too", () => {
    const chunks = chunk(`~~~txt\n${"x".repeat(80)}\n~~~`, 30);
    for (const value of chunks) {
      expect((value.match(/~~~/g) ?? []).length % 2).toBe(0);
    }
  });
});
