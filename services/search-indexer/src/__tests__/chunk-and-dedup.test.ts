import { describe, it, expect } from "vitest";
import { chunkText } from "../session-documents.js";
import { deduplicateChunkHits, normalizeDocumentsInPlace } from "../server.js";
import type { SearchDocument } from "../types.js";

// ---------------------------------------------------------------------------
// chunkText
// ---------------------------------------------------------------------------

describe("chunkText", () => {
  it("returns a single chunk for short text", () => {
    const result = chunkText("hello world", 100);
    expect(result).toEqual(["hello world"]);
  });

  it("returns a single chunk when text equals maxChars", () => {
    const text = "a".repeat(100);
    expect(chunkText(text, 100)).toEqual([text]);
  });

  it("splits long text into multiple chunks", () => {
    const text = "a".repeat(250);
    const chunks = chunkText(text, 100);
    expect(chunks.length).toBe(3);
    expect(chunks.join("")).toBe(text);
  });

  it("prefers splitting at newline boundaries", () => {
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i}: ${"x".repeat(20)}`);
    const text = lines.join("\n");
    const chunks = chunkText(text, 80);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(80);
    }
    const reassembled = chunks.join("\n");
    expect(reassembled).toBe(text);
  });

  it("handles text with no newlines", () => {
    const text = "abcdefghij".repeat(5);
    const chunks = chunkText(text, 20);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("")).toBe(text);
  });

  it("returns empty array content for empty string", () => {
    expect(chunkText("", 100)).toEqual([""]);
  });

  it("preserves all content across chunks (no data loss)", () => {
    const text = "The quick brown fox jumps over the lazy dog.\n".repeat(100);
    const chunks = chunkText(text, 200);
    const total = chunks.reduce((sum, c) => sum + c.length, 0);
    const newlines = chunks.length - 1;
    expect(total + newlines).toBe(text.length);
  });
});

// ---------------------------------------------------------------------------
// deduplicateChunkHits
// ---------------------------------------------------------------------------

describe("deduplicateChunkHits", () => {
  it("passes through non-session_message hits unchanged", () => {
    const hits = [
      { type: "job", id: "j1", session_key: "x" },
      { type: "agent", id: "a1" },
      { type: "skill", id: "s1" },
    ];
    expect(deduplicateChunkHits(hits)).toEqual(hits);
  });

  it("keeps the first session_message hit per lineage and seq", () => {
    const hits = [
      { type: "session_message", id: "m:k:0:c0", session_key: "k", lineage: "l1", seq: 1 },
      { type: "session_message", id: "m:k:0:c1", session_key: "k", lineage: "l1", seq: 1 },
      { type: "session_message", id: "m:k:0:c2", session_key: "k", lineage: "l1", seq: 1 },
    ];
    const result = deduplicateChunkHits(hits);
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("m:k:0:c0");
  });

  it("keeps different seq values from the same session lineage", () => {
    const hits = [
      { type: "session_message", id: "m:k:0:c0", session_key: "k", lineage: "l1", seq: 1 },
      { type: "session_message", id: "m:k:1:c0", session_key: "k", lineage: "l1", seq: 2 },
      { type: "session_message", id: "m:k:0:c1", session_key: "k", lineage: "l1", seq: 1 },
    ];
    const result = deduplicateChunkHits(hits);
    expect(result).toHaveLength(2);
    expect(result.map((h) => h.id)).toEqual(["m:k:0:c0", "m:k:1:c0"]);
  });

  it("keeps chunks from different sessions", () => {
    const hits = [
      { type: "session_message", id: "m:a:0:c0", session_key: "a", lineage: "l1", seq: 1 },
      { type: "session_message", id: "m:b:0:c0", session_key: "b", lineage: "l1", seq: 1 },
    ];
    expect(deduplicateChunkHits(hits)).toHaveLength(2);
  });

  it("handles mixed hit types in order", () => {
    const hits = [
      { type: "job", id: "j1" },
      { type: "session_message", id: "m:k:5:c0", session_key: "k", lineage: "l1", seq: 6 },
      { type: "session_message", id: "m:k:5:c1", session_key: "k", lineage: "l1", seq: 6 },
      { type: "agent", id: "a1" },
      { type: "session_message", id: "m:k:6", session_key: "k", lineage: "l1", seq: 7 },
    ];
    const result = deduplicateChunkHits(hits);
    expect(result).toHaveLength(4);
    expect(result.map((h) => h.id)).toEqual(["j1", "m:k:5:c0", "a1", "m:k:6"]);
  });

  it("passes through legacy session messages without durable identity", () => {
    const hits = [
      { type: "session_message", id: "m1", session_key: "k", lineage: null, seq: null },
      { type: "session_message", id: "m2", session_key: "k", lineage: null, seq: null },
    ];
    expect(deduplicateChunkHits(hits)).toHaveLength(2);
  });

  it("keeps the same seq from different lineages", () => {
    const hits = [
      { type: "session_message", id: "old", session_key: "k", lineage: "old", seq: 1 },
      { type: "session_message", id: "new", session_key: "k", lineage: "new", seq: 1 },
    ];
    expect(deduplicateChunkHits(hits)).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// normalizeDocumentsInPlace
// ---------------------------------------------------------------------------

describe("normalizeDocumentsInPlace", () => {
  it("normalises simple document IDs in place", () => {
    const docs: SearchDocument[] = [
      { id: "job-123", type: "job", source_id: "123", title: "Test", body: "" },
    ];
    normalizeDocumentsInPlace(docs);
    expect(docs[0].id).toBe("job-123");
  });

  it("hashes IDs that contain invalid characters", () => {
    const docs: SearchDocument[] = [
      { id: "path/with spaces/and?special=chars", type: "job", source_id: "x", title: "T", body: "" },
    ];
    normalizeDocumentsInPlace(docs);
    expect(docs[0].id).toMatch(/^doc_[a-f0-9]{64}$/);
  });

  it("computes created_at_ts from ISO string", () => {
    const docs: SearchDocument[] = [
      { id: "d1", type: "job", source_id: "x", title: "T", body: "", created_at: "2026-01-15T12:00:00Z" },
    ];
    normalizeDocumentsInPlace(docs);
    expect(docs[0].created_at_ts).toBe(Math.floor(new Date("2026-01-15T12:00:00Z").getTime() / 1000));
  });

  it("does not overwrite existing ts values", () => {
    const docs: SearchDocument[] = [
      { id: "d1", type: "job", source_id: "x", title: "T", body: "", created_at: "2026-01-15T12:00:00Z", created_at_ts: 999 },
    ];
    normalizeDocumentsInPlace(docs);
    expect(docs[0].created_at_ts).toBe(999);
  });

  it("mutates in place (same array reference)", () => {
    const docs: SearchDocument[] = [
      { id: "d1", type: "job", source_id: "x", title: "T", body: "" },
    ];
    const ref = docs[0];
    normalizeDocumentsInPlace(docs);
    expect(docs[0]).toBe(ref);
  });
});
