import { describe, expect, it } from "vitest";
import { memorySpaceRefServerOfUrl } from "./memory-space-ref-server.js";
import {
  MEMORY_SPACE_REF_SCHEMES,
  formatMemorySpaceRef,
  memorySpaceRefProvider,
  parseMemorySpaceRef,
  type MemorySpaceRef,
} from "./memory-space-ref.js";

/**
 * The one ref every memory space has (Frank, 2026-11-20). The schemes are
 * written out literally here on purpose: they are a stored and wire format, so
 * a rename anywhere that changes one must fail this file.
 */

const PROJECT = "3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b";
const MEMORY = "8d1e2f3a-4b5c-4d6e-8f7a-9b0c1d2e3f4a";

function format(ref: MemorySpaceRef): string {
  const written = formatMemorySpaceRef(ref);
  if (!written.ok) {
    throw new Error(`format refused: ${written.error.message}`);
  }
  return written.value;
}

function parse(input: string): MemorySpaceRef {
  const parsed = parseMemorySpaceRef(input);
  if (!parsed.ok || parsed.form !== "ref") {
    throw new Error(`not a ref: ${input}`);
  }
  return parsed.ref;
}

/** The canonical form: what a parse of `input` formats back to. */
function canonical(input: string): string {
  return format(parse(input));
}

const KINDS: ReadonlyArray<{ kind: string; ref: MemorySpaceRef; written: string }> = [
  { kind: "a fold space", ref: { scheme: "fold-space", spaceId: "acme-notes" }, written: "fold-space:acme-notes" },
  {
    kind: "a Fold Community project",
    ref: { scheme: "fold-community", server: { host: "fold.example.com", port: 443 }, spaceId: PROJECT },
    written: `fold-community://fold.example.com/${PROJECT}`,
  },
  {
    kind: "an Arc instance's own Memory Space",
    ref: { scheme: "arc", server: { host: "arc.example.com", port: 443 }, spaceId: MEMORY },
    written: `arc://arc.example.com/${MEMORY}`,
  },
];

describe("a memory space's one ref, per kind", () => {
  it.each(KINDS)("names $kind as $written and reads it back", ({ ref, written }) => {
    expect(format(ref)).toBe(written);
    expect(parse(written)).toEqual(ref);
  });

  it("names a Fold Community server on another port with that port", () => {
    const ref: MemorySpaceRef = {
      scheme: "fold-community",
      server: { host: "localhost", port: 8765 },
      spaceId: PROJECT,
    };
    expect(format(ref)).toBe(`fold-community://localhost:8765/${PROJECT}`);
    expect(parse(format(ref))).toEqual(ref);
  });

  it.each(KINDS)("addresses a file and a line span inside $kind the same way", ({ ref, written }) => {
    const span = { ...ref, file: { path: "decisions/pricing.md", lines: { start: 12, end: 40 } } };
    expect(format(span)).toBe(`${written}/decisions/pricing.md#L12-40`);
    expect(parse(`${written}/decisions/pricing.md#L12-40`)).toEqual(span);

    const line = { ...ref, file: { path: "decisions/pricing.md", lines: { start: 12, end: 12 } } };
    expect(format(line)).toBe(`${written}/decisions/pricing.md#L12`);
    expect(parse(`${written}/decisions/pricing.md#L12`)).toEqual(line);

    const whole = { ...ref, file: { path: "README.md" } };
    expect(format(whole)).toBe(`${written}/README.md`);
    expect(parse(`${written}/README.md`)).toEqual(whole);
  });

  it("percent-encodes a path segment by segment, and reads it back decoded", () => {
    const ref: MemorySpaceRef = {
      scheme: "fold-space",
      spaceId: "acme-notes",
      file: { path: "notes/Café plans, v2.md" },
    };
    expect(format(ref)).toBe("fold-space:acme-notes/notes/Caf%C3%A9%20plans%2C%20v2.md");
    expect(parse("fold-space:acme-notes/notes/Caf%C3%A9%20plans%2C%20v2.md")).toEqual(ref);
  });
});

describe("which provider keeps the spaces a scheme names, in one table", () => {
  it("maps fold-space to Fold, fold-community to Fold Community, and arc to the instance's own spaces", () => {
    expect(Object.keys(MEMORY_SPACE_REF_SCHEMES)).toEqual(["fold-space", "fold-community", "arc"]);
    expect(memorySpaceRefProvider({ scheme: "fold-space" })).toBe("fold-cloud");
    expect(memorySpaceRefProvider({ scheme: "fold-community" })).toBe("fold-community");
    expect(memorySpaceRefProvider({ scheme: "arc" })).toBe("instance");
  });

  it("gives a server to the two schemes that need one, and none to a fold space", () => {
    expect(MEMORY_SPACE_REF_SCHEMES["fold-space"].server).toBe(false);
    expect(MEMORY_SPACE_REF_SCHEMES["fold-community"].server).toBe(true);
    expect(MEMORY_SPACE_REF_SCHEMES.arc.server).toBe(true);
  });
});

describe("the canonical form", () => {
  it("lower-cases the host and the scheme", () => {
    expect(canonical(`ARC://Arc.Example.COM/${MEMORY}`)).toBe(`arc://arc.example.com/${MEMORY}`);
    expect(canonical("FOLD-SPACE:acme-notes")).toBe("fold-space:acme-notes");
    expect(canonical(`Fold-Community://FOLD.example.com/${PROJECT}`)).toBe(
      `fold-community://fold.example.com/${PROJECT}`,
    );
  });

  it("drops port 443, reads a missing port as 443, and keeps any other port", () => {
    expect(canonical(`arc://arc.example.com:443/${MEMORY}`)).toBe(`arc://arc.example.com/${MEMORY}`);
    expect(parse(`arc://arc.example.com/${MEMORY}`)).toMatchObject({ server: { port: 443 } });
    expect(canonical(`arc://arc.example.com:8443/${MEMORY}`)).toBe(`arc://arc.example.com:8443/${MEMORY}`);
    expect(canonical(`arc://arc.example.com:80/${MEMORY}`)).toBe(`arc://arc.example.com:80/${MEMORY}`);
    expect(canonical(`arc://arc.example.com:0443/${MEMORY}`)).toBe(`arc://arc.example.com/${MEMORY}`);
  });

  it("writes an IP address in its one spelling", () => {
    expect(canonical(`arc://10.0.0.7:18789/${MEMORY}`)).toBe(`arc://10.0.0.7:18789/${MEMORY}`);
    expect(canonical(`arc://[0:0:0:0:0:0:0:1]:8080/${MEMORY}`)).toBe(`arc://[::1]:8080/${MEMORY}`);
    expect(canonical(`arc://[FE80::A]/${MEMORY}`)).toBe(`arc://[fe80::a]/${MEMORY}`);
  });

  it("writes one line as #L<n> and a path's escapes in one spelling", () => {
    expect(canonical("fold-space:acme-notes/a.md#L7-7")).toBe("fold-space:acme-notes/a.md#L7");
    expect(canonical("fold-space:acme-notes/a.md#L007-010")).toBe("fold-space:acme-notes/a.md#L7-10");
    expect(canonical("fold-space:acme-notes/%61%7e@x.md")).toBe("fold-space:acme-notes/a~%40x.md");
  });

  it("is a fixed point: the canonical form of a canonical ref is itself", () => {
    for (const input of [
      `ARC://Arc.Example.COM:443/${MEMORY}/notes/a%20b.md#L3-3`,
      "fold-space:acme-notes/%61.md",
      `fold-community://[::1]:8765/${PROJECT}/x.md#L1-2`,
    ]) {
      const once = canonical(input);
      expect(canonical(once)).toBe(once);
    }
  });
});

describe("a ref's server, from an account's address", () => {
  it("keeps the host and port and leaves the protocol, path and credentials behind", () => {
    expect(memorySpaceRefServerOfUrl("https://Fold.Example.com/api/v1")).toEqual({
      ok: true,
      value: { host: "fold.example.com", port: 443 },
    });
    expect(memorySpaceRefServerOfUrl("https://user:secret@fold.example.com:8765/")).toEqual({
      ok: true,
      value: { host: "fold.example.com", port: 8765 },
    });
  });

  it("puts an http address with no port on 80, so its ref says so", () => {
    const server = memorySpaceRefServerOfUrl("http://localhost");
    expect(server).toEqual({ ok: true, value: { host: "localhost", port: 80 } });
    const ref: MemorySpaceRef = { scheme: "fold-community", server: { host: "localhost", port: 80 }, spaceId: PROJECT };
    expect(format(ref)).toBe(`fold-community://localhost:80/${PROJECT}`);
  });

  it("refuses an address that is not http or https", () => {
    expect(memorySpaceRefServerOfUrl("ftp://fold.example.com")).toMatchObject({
      ok: false,
      error: { code: "bad_server" },
    });
    expect(memorySpaceRefServerOfUrl("not an address")).toMatchObject({ ok: false, error: { code: "bad_server" } });
  });
});
