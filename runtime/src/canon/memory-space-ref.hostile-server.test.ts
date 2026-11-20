import { describe, expect, it } from "vitest";
import type { MemorySpaceRefErrorCode } from "./memory-space-ref-error.js";
import { memorySpaceRefServerOfUrl } from "./memory-space-ref-server.js";
import { formatMemorySpaceRef, parseMemorySpaceRef, type MemorySpaceRef } from "./memory-space-ref.js";

/**
 * Hostile servers, schemes and ids (AGENTS.md, "Attack what you build"): a
 * ref names one server and one space in one spelling, carries no credential,
 * and never echoes what it was handed raw. Paths: `memory-space-ref.hostile.test.ts`.
 */

const MEMORY = "8d1e2f3a-4b5c-4d6e-8f7a-9b0c1d2e3f4a";

function refusedWith(input: string): MemorySpaceRefErrorCode | "accepted" {
  const parsed = parseMemorySpaceRef(input);
  return parsed.ok ? "accepted" : parsed.error.code;
}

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

describe("an IPv4 address written as IPv6 is refused, as a second spelling of the IPv4 server", () => {
  it.each([
    ["IPv4-mapped, dotted", "[::ffff:127.0.0.1]"],
    ["IPv4-mapped, in hex", "[::ffff:7f00:1]"],
    ["IPv4-mapped, written out", "[0:0:0:0:0:ffff:7f00:1]"],
    ["IPv4-compatible, dotted", "[::127.0.0.1]"],
    ["IPv4-compatible, in hex", "[::7f00:1]"],
  ])("refuses %s", (_why, host) => {
    expect(refusedWith(`arc://${host}/${MEMORY}`)).toBe("bad_server");
    expect(memorySpaceRefServerOfUrl(`https://${host}/`)).toMatchObject({ ok: false, error: { code: "bad_server" } });
  });

  it("keeps the loopback and unspecified addresses, which are IPv6's own", () => {
    expect(refusedWith(`arc://[::1]/${MEMORY}`)).toBe("accepted");
    expect(refusedWith(`arc://[::]/${MEMORY}`)).toBe("accepted");
  });
});

describe("a host is valid in a ref exactly when it is valid in an account's address", () => {
  it.each([
    ["invalid punycode", "xn--a.example", false],
    ["punycode that decodes to nothing valid", "xn--zz.example", false],
    ["valid punycode", "xn--bcher-kva.example", true],
    ["a plain name", "fold.example.com", true],
  ])("judges %s the same way in both", (_why, host, valid) => {
    expect(refusedWith(`arc://${host}/${MEMORY}`)).toBe(valid ? "accepted" : "bad_server");
    expect(memorySpaceRefServerOfUrl(`https://${host}/`).ok).toBe(valid);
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
    ["fold-spaces:acme-notes/a.md", "fold-spaces", "acme-notes/a.md"],
    ["fold_space:acme-notes/a.md", "fold_space", "acme-notes/a.md"],
    ["foldspace:acme-notes/a.md", "foldspace", "acme-notes/a.md"],
    ["fold-spaces://fold.example.com/x", "fold-spaces", "//fold.example.com/x"],
    ["arcs://arc.example.com/x", "arcs", "//arc.example.com/x"],
    ["arc:/arc.example.com/x", "arc", "/arc.example.com/x"],
    ["fold-community:/fold.example.com/x", "fold-community", "/fold.example.com/x"],
    ["fоld-space:acme-notes/a.md", "fоld-space", "acme-notes/a.md"],
    ["аrc://arc.example.com/x", "аrc", "//arc.example.com/x"],
    ["ＡＲＣ://arc.example.com/x", "ＡＲＣ", "//arc.example.com/x"],
  ])("reads the look-alike %s as a memory ref of a space so named, its path unjudged", (input, space, unjudgedPath) => {
    expect(parseMemorySpaceRef(input)).toEqual({
      ok: true,
      form: "legacy",
      legacy: { form: "memory-ref", space, unjudgedPath },
    });
  });

  it("refuses a fold space ref that names a server, and a server ref that names none", () => {
    expect(refusedWith("fold-space://fold.example.com/acme-notes")).toBe("bad_space_id");
    expect(refusedWith("arc://arc.example.com")).toBe("bad_space_id");
    expect(refusedWith("arc://arc.example.com/")).toBe("bad_space_id");
  });
});

describe("a space id is the provider's own id, in its own grammar", () => {
  it.each(["Acme-Notes", "ab", "acme_notes", "-acme", "acme-", "acme%2dnotes", "", MEMORY.toUpperCase()])(
    "refuses the fold space id %j, as Fold does",
    (id) => {
      expect(refusedWith(`fold-space:${id}`)).toBe("bad_space_id");
    },
  );

  it.each(["..", ".hidden", "a%2Fb", "a b", "a:b", "x".repeat(129)])("refuses the server space id %j", (id) => {
    expect(refusedWith(`arc://arc.example.com/${id}`)).toBe("bad_space_id");
  });
});

describe("a server space id that is a UUID has one spelling, in lower case", () => {
  it("reads and writes an upper-case UUID in lower case, so one UUID has one ref", () => {
    const upper = MEMORY.toUpperCase();
    expect(parseMemorySpaceRef(`arc://arc.example.com/${upper}`)).toMatchObject({ ref: { spaceId: MEMORY } });
    expect(
      formatMemorySpaceRef({
        scheme: "fold-community",
        server: { host: "fold.example.com", port: 443 },
        spaceId: upper,
      }),
    ).toEqual({ ok: true, value: `fold-community://fold.example.com/${MEMORY}` });
  });

  it("keeps the case of an id that is not a UUID, which its keeper may tell apart", () => {
    expect(parseMemorySpaceRef("arc://arc.example.com/Notes-A")).toMatchObject({ ref: { spaceId: "Notes-A" } });
  });
});

describe("what a ref was handed is quoted in a refusal, never echoed raw", () => {
  it.each([
    ["a port", "arc://arc.example.com:\u001b[31m/x"],
    ["a port with a newline", "arc://arc.example.com:80\n81/x"],
    ["an IPv6 literal", "arc://[::1\u0085]/x"],
    ["a line fragment", "fold-space:acme-notes/a.md#\u001b[2J\u2028"],
    ["a path segment", "fold-space:acme-notes/a\u001b.md"],
    ["a space id", "fold-space:acme\u009bnotes"],
    ["a server space id", "arc://arc.example.com/a\u202eb"],
    ["a decoded segment with a slash", "fold-space:acme-notes/a%E2%80%AE%2Fb"],
  ])("quotes %s", (_why, input) => {
    const parsed = parseMemorySpaceRef(input);
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.error.message).not.toMatch(/[\p{Cc}\p{Cf}\u2028\u2029]/u);
  });
});

describe("a ref's parts that make no ref are an error value, never a throw", () => {
  const server = { host: "arc.example.com", port: 443 };
  // Parts as a stored row or a JavaScript caller might hand them over.
  const bad = (parts: unknown) => parts as MemorySpaceRef;

  it.each([
    ["no parts at all", null, "not_a_ref"],
    ["an unknown scheme", { scheme: "ARC", server, spaceId: MEMORY }, "not_a_ref"],
    ["no scheme", { server, spaceId: MEMORY }, "not_a_ref"],
    ["a missing server", { scheme: "arc", spaceId: MEMORY }, "bad_server"],
    ["a host that is not a string", { scheme: "arc", server: { host: 7, port: 443 }, spaceId: MEMORY }, "bad_server"],
    [
      "a port that is a string",
      { scheme: "arc", server: { host: "a.example", port: "443" }, spaceId: MEMORY },
      "bad_server",
    ],
    ["a space id that is not a string", { scheme: "arc", server, spaceId: 42 }, "bad_space_id"],
    ["a path that is not a string", { scheme: "fold-space", spaceId: "acme-notes", file: { path: 7 } }, "bad_path"],
    ["a file that is not an object", { scheme: "fold-space", spaceId: "acme-notes", file: "a.md" }, "bad_path"],
    [
      "lines that are a string",
      { scheme: "fold-space", spaceId: "acme-notes", file: { path: "a.md", lines: "3-9" } },
      "bad_lines",
    ],
  ])("refuses %s", (_why, parts, code) => {
    expect(() => formatMemorySpaceRef(bad(parts))).not.toThrow();
    expect(formatMemorySpaceRef(bad(parts))).toMatchObject({ ok: false, error: { code } });
  });

  it("refuses a ref to parse that is not a string", () => {
    expect(parseMemorySpaceRef(undefined as unknown as string)).toMatchObject({
      ok: false,
      error: { code: "not_a_ref" },
    });
  });
});
