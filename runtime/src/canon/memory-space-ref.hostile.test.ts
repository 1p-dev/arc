import { describe, expect, it } from "vitest";
import type { MemorySpaceRefErrorCode } from "./memory-space-ref-error.js";
import {
  MEMORY_SPACE_REF_MAX_LENGTH,
  formatMemorySpaceRef,
  parseMemorySpaceRef,
  type MemorySpaceRef,
} from "./memory-space-ref.js";

/**
 * Hostile input (AGENTS.md, "Attack what you build"): a ref names a file that
 * a reader will open, so nothing in one may leave its space, carry a
 * credential, or read two ways.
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
  ["a malformed escape", "notes%E0%A4%A.md"],
  ["a lone percent", "100%.md"],
  ["a raw space", "my notes.md"],
  ["a query", "notes.md?raw=1"],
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
  ])("and is never written: %s", (path) => {
    const written = formatMemorySpaceRef({ scheme: "fold-space", spaceId: "acme-notes", file: { path } });
    expect(written).toMatchObject({ ok: false, error: { code: "bad_path" } });
  });
});

describe("a server is a host and a port, nothing else", () => {
  it.each([
    ["userinfo", "user@fold.example.com"],
    ["userinfo with a password", "user:secret@fold.example.com"],
    ["an empty userinfo", "@fold.example.com"],
  ])("refuses %s", (_why, authority) => {
    expect(refusedWith(`fold-community://${authority}/${MEMORY}`)).toBe("bad_server");
  });

  it.each([
    ["an empty host", ""],
    ["a port with no host", ":8080"],
    ["port 0", "fold.example.com:0"],
    ["port 65536", "fold.example.com:65536"],
    ["a six-digit port", "fold.example.com:100000"],
    ["an empty port", "fold.example.com:"],
    ["a signed port", "fold.example.com:+80"],
    ["a port with letters", "fold.example.com:80a"],
    ["two ports", "fold.example.com:80:81"],
    ["an IPv6 zone", "[fe80::1%25eth0]"],
    ["a name in brackets", "[fold.example.com]"],
    ["an unclosed bracket", "[::1"],
    ["a Cyrillic look-alike", "аrc.example.com"],
    ["a fullwidth look-alike", "ａrc.example.com"],
    ["a raw international name", "bücher.example"],
    ["an IPv4 address in hex", "0x7f.0.0.1"],
    ["an IPv4 address with three parts", "127.0.1"],
    ["an IPv4 address in one number", "2130706433"],
    ["an out-of-range IPv4 address", "256.1.1.1"],
    ["an underscore", "my_host.example.com"],
    ["a trailing dot", "fold.example.com."],
    ["an empty label", "fold..example.com"],
    ["a 64-character label", `${"a".repeat(64)}.example.com`],
    ["a host over 253 characters", `${"a.".repeat(127)}com`],
    ["a hyphen at a label's edge", "-fold.example.com"],
  ])("refuses %s", (_why, authority) => {
    expect(refusedWith(`arc://${authority}/${MEMORY}`)).toBe("bad_server");
  });

  it("accepts a plain name with one label, a punycode name and an IP literal", () => {
    expect(refusedWith(`arc://localhost/${MEMORY}`)).toBe("accepted");
    expect(refusedWith(`arc://xn--bcher-kva.example/${MEMORY}`)).toBe("accepted");
    expect(refusedWith(`arc://192.168.1.20:18789/${MEMORY}`)).toBe("accepted");
    expect(refusedWith(`arc://[2001:db8::7]:18789/${MEMORY}`)).toBe("accepted");
  });

  it("is never written with a credential or a bad port", () => {
    for (const server of [
      { host: "user@fold.example.com", port: 443 },
      { host: "fold.example.com", port: 0 },
      { host: "fold.example.com", port: 65536 },
      { host: "fold.example.com", port: 80.5 },
      { host: "fold.example.com/evil", port: 443 },
    ]) {
      const ref: MemorySpaceRef = { scheme: "arc", server, spaceId: MEMORY };
      expect(formatMemorySpaceRef(ref), JSON.stringify(server)).toMatchObject({
        ok: false,
        error: { code: "bad_server" },
      });
    }
  });
});

describe("only the three schemes are refs, in any case and spelled exactly", () => {
  it("reads a scheme in upper or mixed case as itself", () => {
    expect(parseMemorySpaceRef("FOLD-SPACE:acme-notes")).toMatchObject({
      ok: true,
      form: "ref",
      ref: { scheme: "fold-space" },
    });
    expect(parseMemorySpaceRef(`Arc://arc.example.com/${MEMORY}`)).toMatchObject({
      ok: true,
      form: "ref",
      ref: { scheme: "arc" },
    });
  });

  it.each([
    "fold-spaces:acme-notes/a.md",
    "fold_space:acme-notes/a.md",
    "foldspace:acme-notes/a.md",
    "fold-spaces://fold.example.com/x",
    "arcs://arc.example.com/x",
    "arc:/arc.example.com/x",
    "fold-community:/fold.example.com/x",
    "fоld-space:acme-notes/a.md",
    "аrc://arc.example.com/x",
    "ＡＲＣ://arc.example.com/x",
  ])("never reads the look-alike %s as a ref", (input) => {
    const parsed = parseMemorySpaceRef(input);
    expect(parsed.ok && parsed.form === "ref").toBe(false);
  });

  it("refuses a fold space ref that names a server, and a server ref that names none", () => {
    expect(refusedWith("fold-space://fold.example.com/acme-notes")).toBe("bad_space_id");
    expect(refusedWith("arc://arc.example.com")).toBe("bad_space_id");
    expect(refusedWith("arc://arc.example.com/")).toBe("bad_space_id");
  });
});

describe("a space id is the provider's own id, in its own grammar", () => {
  it.each(["Acme-Notes", "ab", "acme_notes", "-acme", "acme-", "acme%2dnotes", ""])(
    "refuses the fold space id %j",
    (id) => {
      expect(refusedWith(`fold-space:${id}`)).toBe("bad_space_id");
    },
  );

  it.each(["..", ".hidden", "a%2Fb", "a b", "a:b", "x".repeat(129)])("refuses the server space id %j", (id) => {
    expect(refusedWith(`arc://arc.example.com/${id}`)).toBe("bad_space_id");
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
