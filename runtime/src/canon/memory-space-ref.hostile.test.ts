import { describe, expect, it } from "vitest";
import type { MemorySpaceRefErrorCode } from "./memory-space-ref-error.js";
import {
  MEMORY_SPACE_REF_MAX_LENGTH,
  formatMemorySpaceRef,
  parseMemorySpaceRef,
  type MemorySpaceRef,
} from "./memory-space-ref.js";

/**
 * Hostile paths and spans (AGENTS.md, "Attack what you build"): a ref names a
 * file that a reader will open, so nothing in one may leave its space or read
 * two ways. Servers, schemes and ids: `memory-space-ref.hostile-server.test.ts`.
 */

const MEMORY = "8d1e2f3a-4b5c-4d6e-8f7a-9b0c1d2e3f4a";
const HEADS = [
  "fold-space:acme-notes",
  `fold-community://fold.example.com/${MEMORY}`,
  `arc://arc.example.com/${MEMORY}`,
] as const;

function refusedWith(input: string): MemorySpaceRefErrorCode | "accepted" {
  const parsed = parseMemorySpaceRef(input);
  return parsed.ok ? "accepted" : parsed.error.code;
}

function refusalMessage(input: string): string {
  const parsed = parseMemorySpaceRef(input);
  return parsed.ok ? "accepted" : parsed.error.message;
}

const TRAVERSALS = [
  ["a `..` segment", "../secret.md"],
  ["a `..` segment inside the path", "notes/../../secret.md"],
  ["a `.` segment", "./notes.md"],
  ["an absolute path (a doubled slash)", "/etc/passwd"],
  ["a trailing slash", "notes/"],
  ["a raw backslash", "notes\\..\\secret.md"],
  ["an encoded backslash", "notes%5C..%5Csecret.md"],
  ["an encoded slash", "..%2Fsecret.md"],
  ["encoded dots", "%2e%2e/secret.md"],
  ["upper-case encoded dots", "%2E%2E/secret.md"],
  ["half-encoded dots", ".%2e/secret.md"],
  ["double-encoded dots", "%252e%252e/secret.md"],
  ["triple-encoded dots", "%25252e%25252e/secret.md"],
  ["a double-encoded slash", "a%252Fb.md"],
  ["an encoded NUL", "notes%00.md"],
  ["an encoded newline", "notes%0A.md"],
  ["fullwidth dots", "%EF%BC%8E%EF%BC%8E/secret.md"],
  ["a fullwidth solidus", "a%EF%BC%8Fb.md"],
  ["a two-dot leader", "%E2%80%A5/secret.md"],
  ["a drive", "C:/Windows/win.ini"],
  ["an encoded drive", "C%3A/Windows/win.ini"],
  ["a truncated escape", "notes%E0%A4%A.md"],
  ["a lone percent", "100%.md"],
  ["a raw space", "my notes.md"],
  ["a raw query", "notes.md?raw=1"],
] as const;

describe("a path that leaves its space, or reads two ways, is refused", () => {
  for (const head of HEADS) {
    it.each(TRAVERSALS)(`after ${head.split(":")[0]}: %s`, (_why, path) => {
      expect(refusedWith(`${head}/${path}`)).toBe("bad_path");
    });
  }

  it.each([
    ["../secret.md"],
    ["notes/../secret.md"],
    ["/etc/passwd"],
    ["notes\\secret.md"],
    ["notes/"],
    ["C:/Windows/win.ini"],
    ["100%.md"],
    ["％2e％2e/x.md"],
    ["．．/secret.md"],
    ["a\u0000b.md"],
    ["http:evil.com/a.md"],
    ["notes/a?raw=1.md"],
    ["notes/a#L1.md"],
    ["notes/a\u202eb.md"],
    ["notes/a\u2028b.md"],
    ["notes/a\u2060b.md"],
    ["a\uff0fb.md"],
    ["notes/\u2025"],
  ])("and is never written: %j", (path) => {
    const written = formatMemorySpaceRef({ scheme: "fold-space", spaceId: "acme-notes", file: { path } });
    expect(written).toMatchObject({ ok: false, error: { code: "bad_path" } });
  });
});

describe("a path holds no control or invisible character, encoded or not", () => {
  it.each([
    ["NEL, a C1 control", "a%C2%85b.md"],
    ["CSI, which a terminal reads as ESC [", "a%C2%9B31m.md"],
    ["ESC", "a%1B%5B2Jb.md"],
    ["the line separator", "a%E2%80%A8b.md"],
    ["the paragraph separator", "a%E2%80%A9b.md"],
    ["a right-to-left override", "invoice%E2%80%AEdm.exe"],
    ["a right-to-left isolate", "a%E2%81%A7b.md"],
    ["a left-to-right embedding", "a%E2%80%AAb.md"],
    ["a zero-width space", "a%E2%80%8Bb.md"],
    ["the word joiner", "a%E2%81%A0b.md"],
    ["the byte-order mark", "%EF%BB%BFa.md"],
    ["an interlinear annotation anchor", "a%EF%BF%B9b.md"],
    ["a tag character", "a%F3%A0%81%81b.md"],
  ])("refuses %s", (_why, path) => {
    for (const head of HEADS) {
      expect(refusedWith(`${head}/notes/${path}`), head).toBe("bad_path");
      expect(refusalMessage(`${head}/notes/${path}`)).toContain("control or invisible character");
    }
  });
});

describe("a path keeps the format characters real names hold, encoded or not", () => {
  it.each([
    ["a Persian name with a zero-width non-joiner", "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645.md"],
    ["an emoji sequence with zero-width joiners", "\u{1f469}\u200d\u{1f4bb} notes.md"],
    ["a soft hyphen", "Donau\u00addampf.md"],
    ["a left-to-right mark", "\u05e9\u05dc\u05d5\u05dd\u200e v2.md"],
    ["a right-to-left mark", "notes\u200f.md"],
    ["a region flag", "\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f} trip.md"],
  ])("reads %s as itself", (_why, name) => {
    const written = formatMemorySpaceRef({
      scheme: "fold-space",
      spaceId: "acme-notes",
      file: { path: `notes/${name}` },
    });
    expect(written.ok, name).toBe(true);
    const encoded = written.ok ? written.value : "";
    expect(parseMemorySpaceRef(encoded)).toMatchObject({ ok: true, ref: { file: { path: `notes/${name}` } } });
    for (const head of HEADS) {
      expect(parseMemorySpaceRef(`${head}/notes/${encodeURIComponent(name)}`), head).toMatchObject({
        ok: true,
        ref: { file: { path: `notes/${name}` } },
      });
    }
  });
});

describe("a path's first segment holds no colon, so it never reads as a scheme or a drive", () => {
  it.each([
    ["a web scheme", "http:evil.com"],
    ["a script scheme", "javascript:alert(1)"],
    ["an encoded colon", "http%3Aevil.com"],
    ["a drive", "C:"],
    ["a colon mid-name", "a:b.md"],
  ])("refuses %s", (_why, first) => {
    expect(refusedWith(`fold-space:acme-notes/${first}`)).toBe("bad_path");
    expect(refusedWith(`fold-space:acme-notes/${first}/x.md`)).toBe("bad_path");
    expect(refusalMessage(`fold-space:acme-notes/${first}`)).toContain("colon in the first segment");
  });

  it("keeps a colon in any later segment", () => {
    expect(parseMemorySpaceRef("fold-space:acme-notes/notes/10:30.md")).toMatchObject({
      ok: true,
      ref: { file: { path: "notes/10:30.md" } },
    });
  });
});

describe("a path holds no ? or #, which end a path in a URL, as the read action refuses them", () => {
  it.each([
    ["an encoded question mark", "notes%3Fraw=1.md"],
    ["an encoded hash", "notes%23L1.md"],
    ["a lone encoded question mark", "%3F"],
    ["a lone encoded hash", "%23"],
  ])("refuses %s", (_why, path) => {
    for (const head of HEADS) {
      expect(refusedWith(`${head}/${path}`), head).toBe("bad_path");
    }
  });
});

describe("a segment that becomes path syntax in Unicode's compatibility form (NFKC) is refused", () => {
  it.each([
    ["fullwidth dots", "%EF%BC%8E%EF%BC%8E"],
    ["a fullwidth dot alone", "%EF%BC%8E"],
    ["a one-dot leader", "%E2%80%A4"],
    ["a two-dot leader", "%E2%80%A5"],
    ["an ellipsis, which folds to dots alone", "%E2%80%A6"],
    ["a fullwidth solidus", "a%EF%BC%8Fb.md"],
    ["a fullwidth reverse solidus", "a%EF%BC%BCb.md"],
    ["a fullwidth colon in a later segment", "a%EF%BC%9Ab.md"],
    ["a small colon", "a%EF%B9%95b.md"],
    ["a fullwidth percent", "a%EF%BC%85b.md"],
    ["a fullwidth question mark", "a%EF%BC%9Fb.md"],
    ["a double question mark", "a%E2%81%87b.md"],
    ["a fullwidth number sign", "a%EF%BC%83b.md"],
    ["a symbol that folds to a slash (account of)", "%E2%84%80.md"],
  ])("refuses %s", (_why, segment) => {
    for (const head of HEADS) {
      expect(refusedWith(`${head}/notes/${segment}`), head).toBe("bad_path");
      expect(refusedWith(`${head}/notes/${segment}/x.md`), head).toBe("bad_path");
    }
    expect(refusalMessage(`fold-space:acme-notes/notes/${segment}`)).toContain("NFKC");
  });

  it.each([
    ["a decomposed accent, as macOS writes it", "cafe%CC%81.md", "cafe\u0301.md"],
    ["a decomposed folder", "cafe%CC%81/menu.md", "cafe\u0301/menu.md"],
    ["a ligature", "%EF%AC%81le.md", "\ufb01le.md"],
    ["a circled digit", "%E2%91%A0.md", "\u2460.md"],
    ["a fullwidth dot before a name", "%EF%BC%8Eenv", "\uff0eenv"],
    ["an ellipsis inside a name", "wait%E2%80%A6.md", "wait\u2026.md"],
  ])("takes %s exactly as given, never normalized", (_why, encoded, decoded) => {
    for (const head of HEADS) {
      expect(parseMemorySpaceRef(`${head}/${encoded}`), head).toMatchObject({
        ok: true,
        ref: { file: { path: decoded } },
      });
    }
    const written = formatMemorySpaceRef({ scheme: "fold-space", spaceId: "acme-notes", file: { path: decoded } });
    expect(written).toEqual({ ok: true, value: `fold-space:acme-notes/${encoded}` });
  });

  it("tells a decomposed name from the composed one", () => {
    const composed = parseMemorySpaceRef("fold-space:acme-notes/caf%C3%A9.md");
    const decomposed = parseMemorySpaceRef("fold-space:acme-notes/cafe%CC%81.md");
    expect(composed).toMatchObject({ ok: true, ref: { file: { path: "caf\u00e9.md" } } });
    expect(decomposed).toMatchObject({ ok: true, ref: { file: { path: "cafe\u0301.md" } } });
  });

  it("reads a composed name in another script as itself", () => {
    expect(parseMemorySpaceRef("fold-space:acme-notes/caf%C3%A9/%E7%AC%94%E8%AE%B0.md")).toMatchObject({
      ok: true,
      ref: { file: { path: "café/笔记.md" } },
    });
  });
});

describe("an escape the decoder cannot read is refused by the decoder", () => {
  it.each([
    ["overlong UTF-8 dots", "%C0%AE%C0%AE/secret.md"],
    ["a lone surrogate", "a%ED%A0%80.md"],
    ["a cut-off sequence", "a%E2%80.md"],
  ])("refuses %s as a malformed escape", (_why, path) => {
    expect(refusedWith(`fold-space:acme-notes/${path}`)).toBe("bad_path");
    expect(refusalMessage(`fold-space:acme-notes/${path}`)).toContain("malformed percent escape");
  });

  it("refuses an escape short of two hex digits before decoding", () => {
    expect(refusalMessage("fold-space:acme-notes/notes%E0%A4%A.md")).toContain("carries only percent-encoded");
  });
});

describe("a line span is whole lines, after a path", () => {
  it.each([
    ["line 0", "a.md#L0"],
    ["a span that runs backwards", "a.md#L9-3"],
    ["an open end", "a.md#L3-"],
    ["no line", "a.md#L"],
    ["a lower-case l", "a.md#l3"],
    ["two fragments", "a.md#L1#L2"],
    ["ten digits", "a.md#L1234567890"],
    ["a fragment that is not a span", "a.md#top"],
  ])("refuses %s", (_why, tail) => {
    expect(refusedWith(`fold-space:acme-notes/${tail}`)).toBe("bad_lines");
  });

  it("refuses a span with no path to put it in", () => {
    expect(refusedWith("fold-space:acme-notes#L3")).toBe("bad_lines");
    expect(refusedWith(`arc://arc.example.com/${MEMORY}#L3`)).toBe("bad_lines");
  });

  it("never writes a span that is not whole lines", () => {
    for (const lines of [
      { start: 0, end: 3 },
      { start: 5, end: 4 },
      { start: 1.5, end: 2 },
      { start: 1, end: 1_000_000_000 },
    ]) {
      const ref: MemorySpaceRef = { scheme: "fold-space", spaceId: "acme-notes", file: { path: "a.md", lines } };
      expect(formatMemorySpaceRef(ref), JSON.stringify(lines)).toMatchObject({
        ok: false,
        error: { code: "bad_lines" },
      });
    }
  });
});

describe("an oversized input", () => {
  it("is refused by its length before it is read, in any form", () => {
    const long = "a".repeat(MEMORY_SPACE_REF_MAX_LENGTH);
    expect(refusedWith(`fold-space:acme-notes/${long}`)).toBe("too_long");
    expect(refusedWith(`notes:${long}`)).toBe("too_long");
    expect(refusedWith(`fold:${long}`)).toBe("too_long");
    expect(refusedWith(" ".repeat(MEMORY_SPACE_REF_MAX_LENGTH + 1))).toBe("too_long");
  });

  it("is read when it is just inside the limit", () => {
    const head = "fold-space:acme-notes/";
    expect(refusedWith(`${head}${"a".repeat(MEMORY_SPACE_REF_MAX_LENGTH - head.length)}`)).toBe("accepted");
  });
});
