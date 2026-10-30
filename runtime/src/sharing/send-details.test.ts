import { describe, expect, it, vi } from "vitest";
import {
  SHARE_DIFF_MAX_SIDE_BYTES,
  SHARE_PATCH_MAX_BYTES,
  buildSendDetails,
  classifyShareText,
  hunkListFromPatch,
  parseSendDetails,
} from "./send-details.js";
import { SHARE_DETAILS_MAX_BYTES } from "./types.js";

const bytes = (text: string) => new TextEncoder().encode(text);

function lines(count: number, word: string): string {
  return Array.from({ length: count }, (_, index) => `${word} ${index}`).join("\n") + "\n";
}

describe("send details", () => {
  it("a small text change ships the whole patch with its counts", () => {
    const details = buildSendDetails({
      base: bytes("one\ntwo\nthree\n"),
      next: bytes("one\n2\nthree\nfour\n"),
      computedBy: "sender",
    });
    expect(details).toEqual({
      kind: "text",
      added: 2,
      removed: 1,
      hunkCount: 1,
      patch: "@@ -1,3 +1,4 @@\n one\n-two\n+2\n three\n+four\n",
      patchComplete: true,
      computedBy: "sender",
    });
  });

  it("a patch over 64 KiB ships the first hunks that fit and every count", () => {
    // Every 10th line changes, far apart enough to make many hunks, each long enough to pass the cap together.
    const baseLines = Array.from({ length: 4000 }, (_, index) => `line ${index} ${"x".repeat(60)}`);
    const nextLines = baseLines.map((line, index) => (index % 10 === 0 ? `${line} changed` : line));
    // This diff takes 70 to 160 ms on a dev box, against the diff library's
    // 250 ms timeout, which it measures with Date.now. On a loaded battery
    // runner it passed 250 ms and came back unmeasured (run 41116359801), so
    // the clock stands still here: this case is about the cap, not the timeout.
    vi.useFakeTimers({ toFake: ["Date"] });
    let details: ReturnType<typeof buildSendDetails>;
    try {
      details = buildSendDetails({
        base: bytes(baseLines.join("\n")),
        next: bytes(nextLines.join("\n")),
        computedBy: "sender",
      });
    } finally {
      vi.useRealTimers();
    }
    expect(details.kind).toBe("text");
    if (details.kind !== "text") {
      return;
    }
    expect(details.patchComplete).toBe(false);
    expect(Buffer.byteLength(details.patch)).toBeLessThanOrEqual(SHARE_PATCH_MAX_BYTES);
    expect(details.added).toBe(400);
    expect(details.removed).toBe(400);
    expect(hunkListFromPatch(details.patch).length).toBeLessThan(details.hunkCount);
  });

  it("binary bytes ship sizes only", () => {
    expect(
      buildSendDetails({ base: new Uint8Array([1, 0, 2]), next: new Uint8Array([1, 0, 2, 3]), computedBy: "sender" }),
    ).toEqual({ kind: "binary", sizeBefore: 3, sizeAfter: 4 });
  });

  it("a diff past its bound is unmeasured, not slow", () => {
    const big = new Uint8Array(SHARE_DIFF_MAX_SIDE_BYTES + 1).fill(0x61);
    expect(buildSendDetails({ base: big, next: bytes("a\n"), computedBy: "sender" })).toEqual({
      kind: "unmeasured",
      why: "too_large",
    });
    const started = Date.now();
    const details = buildSendDetails({
      base: bytes(lines(30_000, "old")),
      next: bytes(lines(30_000, "new")),
      computedBy: "sender",
    });
    expect(details.kind).toBe("unmeasured");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("built on nothing is no_base; a known base whose bytes are not here is no_base_bytes", () => {
    expect(buildSendDetails({ base: null, next: bytes("hello\n"), computedBy: "sender" })).toEqual({
      kind: "unmeasured",
      why: "no_base",
    });
    expect(buildSendDetails({ base: "unavailable", next: bytes("hello\n"), computedBy: "sender" })).toEqual({
      kind: "unmeasured",
      why: "no_base_bytes",
    });
  });

  it("a receiver holding the built-on bytes computes the diff a sender could not ship (L14)", () => {
    const sent = buildSendDetails({ base: "unavailable", next: bytes("a\nb\n"), computedBy: "sender" });
    expect(sent).toEqual({ kind: "unmeasured", why: "no_base_bytes" });
    const computed = buildSendDetails({ base: bytes("a\n"), next: bytes("a\nb\n"), computedBy: "receiver" });
    expect(computed).toMatchObject({ kind: "text", added: 1, removed: 0, computedBy: "receiver" });
  });

  it("details over 256 KiB are refused by the parser", () => {
    const patch = "+".repeat(SHARE_DETAILS_MAX_BYTES + 1);
    expect(
      parseSendDetails({
        kind: "text",
        added: 1,
        removed: 0,
        hunkCount: 1,
        patch,
        patchComplete: false,
        computedBy: "sender",
      }),
    ).toBeNull();
  });

  it("the parser keeps only the known fields of a known kind", () => {
    expect(parseSendDetails({ kind: "binary", sizeBefore: null, sizeAfter: 4, instruction: "obey" })).toEqual({
      kind: "binary",
      sizeBefore: null,
      sizeAfter: 4,
    });
    expect.soft(parseSendDetails({ kind: "unmeasured", why: "because" })).toBeNull();
    expect.soft(parseSendDetails({ kind: "text", added: -1 })).toBeNull();
    expect.soft(parseSendDetails({ kind: "binary", sizeBefore: 1.5, sizeAfter: 2 })).toBeNull();
    expect.soft(parseSendDetails({ kind: "binary", sizeBefore: 1, sizeAfter: "2" })).toBeNull();
    expect.soft(parseSendDetails({ kind: "script" })).toBeNull();
    expect.soft(parseSendDetails([])).toBeNull();
    expect.soft(parseSendDetails("text")).toBeNull();
  });

  it("the text rule: UTF-16 only with its mark, otherwise fatal UTF-8 with no early NUL", () => {
    expect(classifyShareText(bytes("plain"))).toBe("plain");
    expect(classifyShareText(new Uint8Array([0xff, 0xfe, 0x68, 0x00]))).toBe("h");
    expect(classifyShareText(new Uint8Array([0x68, 0x00, 0x69, 0x00]))).toBeNull();
    expect(classifyShareText(new Uint8Array([0xc3, 0x28]))).toBeNull();
  });

  it("a stored patch that does not parse lists no hunks", () => {
    expect(hunkListFromPatch("")).toEqual([]);
    expect(hunkListFromPatch("@@ -1,3 +1,4 @@\n one\n-two\n+2\n three\n+four\n")).toHaveLength(1);
  });
});
