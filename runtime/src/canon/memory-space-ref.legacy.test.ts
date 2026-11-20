import { describe, expect, it } from "vitest";
import {
  formatLegacyMemoryRef,
  legacyFoldTag,
  parseLegacyFoldRowId,
  parseLegacyMemoryRef,
} from "./memory-space-ref-legacy.js";
import { parseMemorySpaceRef } from "./memory-space-ref.js";

/**
 * Every form that named a memory space before its one ref stays accepted as
 * input for ever (Frank, 2026-11-20), and is tagged by its kind without being
 * looked up: which space it names is the registry's to say. The exception is
 * the memory ref of a space slugged like a prefix or a scheme
 * (`memory-space-ref.ts`).
 */

const UUID = "1c2cb132-9bf7-4573-90d9-e1dd33702d7b";

function legacy(input: string) {
  const parsed = parseMemorySpaceRef(input);
  if (!parsed.ok || parsed.form !== "legacy") {
    throw new Error(`not a legacy form: ${input}`);
  }
  return parsed.legacy;
}

describe("each legacy form, tagged by its kind", () => {
  it("reads fold:<slug> as a Fold source's tag, which is also the id discovery gives a source", () => {
    expect(legacy("fold:docs-vgeipx2t")).toEqual({ form: "fold-tag", id: "fold:docs-vgeipx2t", slug: "docs-vgeipx2t" });
    // Discovery's id when the plain one is taken: the slug and 8 hex of the project.
    expect(legacy("fold:player-one-cdb9f4d5")).toMatchObject({ form: "fold-tag", slug: "player-one-cdb9f4d5" });
  });

  it("reads the two minted source ids by their prefixes", () => {
    expect(legacy(`fold-source:${UUID}`)).toEqual({ form: "fold-source-id", id: `fold-source:${UUID}` });
    expect(legacy(`manual-fold:${UUID}`)).toEqual({ form: "manual-fold-id", id: `manual-fold:${UUID}` });
  });

  it("reads a Fold-only search row's id as its source, path and lines", () => {
    expect(legacy("fold:docs notes/a.md:3-9")).toEqual({
      form: "fold-row",
      source: "fold:docs",
      unjudgedPath: "notes/a.md",
      lines: "3-9",
    });
    expect(legacy("fold:docs notes/a.md")).toEqual({
      form: "fold-row",
      source: "fold:docs",
      unjudgedPath: "notes/a.md",
    });
  });

  it("reads the MCP server's memory ref as a space, a path and an optional span", () => {
    expect(legacy("project-notes:decisions/pricing.md#L12-40")).toEqual({
      form: "memory-ref",
      space: "project-notes",
      unjudgedPath: "decisions/pricing.md",
      lineStart: 12,
      lineEnd: 40,
    });
    expect(legacy("project-notes:decisions/pricing.md#L12")).toEqual({
      form: "memory-ref",
      space: "project-notes",
      unjudgedPath: "decisions/pricing.md",
      lineStart: 12,
    });
  });
});

describe("which form a value is read as, when two grammars could take it", () => {
  it("reads a source prefix as that form only, never as the memory ref of a space with that slug", () => {
    expect(legacy("fold:notes.md")).toMatchObject({ form: "fold-tag", slug: "notes.md" });
    expect(legacy(`manual-fold:${UUID}`)).toMatchObject({ form: "manual-fold-id" });
    // A prefix with nothing after it names nothing, rather than a space called fold.
    expect(parseMemorySpaceRef("fold: notes.md")).toMatchObject({ ok: false, error: { code: "not_a_ref" } });
    expect(parseMemorySpaceRef("manual-fold:")).toMatchObject({ ok: false, error: { code: "not_a_ref" } });
  });

  it("reads the memory ref of a space slugged like a prefix or a scheme as that form: the one exception", () => {
    expect(parseMemorySpaceRef("fold-space:acme-notes/a.md")).toMatchObject({ ok: true, form: "ref" });
    expect(legacy("fold:notes.md")).toMatchObject({ form: "fold-tag" });
    expect(legacy("fold-source:a.md")).toMatchObject({ form: "fold-source-id" });
    expect(legacy("manual-fold:a.md")).toMatchObject({ form: "manual-fold-id" });
    // The MCP memory tools read refs with this parser alone, so they still take it.
    expect(parseLegacyMemoryRef("fold-space:acme-notes/a.md")).toEqual({
      space: "fold-space",
      unjudgedPath: "acme-notes/a.md",
    });
  });

  it("keeps arc:<path> and fold-community:<path>, without //, as the memory ref of a space so named", () => {
    expect(legacy("arc:notes/a.md#L3")).toMatchObject({ form: "memory-ref", space: "arc", unjudgedPath: "notes/a.md" });
    expect(legacy("fold-community:notes/a.md")).toMatchObject({ form: "memory-ref", space: "fold-community" });
  });

  it("refuses what no form takes", () => {
    for (const value of ["", "   ", "just words", "notes/a.md", ":path", "space:#L3"]) {
      expect(parseMemorySpaceRef(value), value).toMatchObject({ ok: false, error: { code: "not_a_ref" } });
    }
  });
});

describe("the legacy grammars, kept exactly as their tools read and wrote them", () => {
  it("writes the MCP memory ref with #L<n> for one line and no span when there is none", () => {
    expect(formatLegacyMemoryRef({ space: "s", path: "a.md", lineStart: 3, lineEnd: 9 })).toBe("s:a.md#L3-9");
    expect(formatLegacyMemoryRef({ space: "s", path: "a.md", lineStart: 3, lineEnd: 3 })).toBe("s:a.md#L3");
    expect(formatLegacyMemoryRef({ space: "s", path: "a.md", lineStart: 3 })).toBe("s:a.md#L3");
    expect(formatLegacyMemoryRef({ space: "s", path: "a.md" })).toBe("s:a.md");
  });

  it("reads an MCP memory ref trimmed, and refuses a span that starts at 0 or runs backwards", () => {
    expect(parseLegacyMemoryRef("  s:notes/My Note.md  ")).toEqual({ space: "s", unjudgedPath: "notes/My Note.md" });
    expect(parseLegacyMemoryRef("s:a.md#L0")).toBeNull();
    expect(parseLegacyMemoryRef("s:a.md#L9-3")).toBeNull();
    expect(parseLegacyMemoryRef("a/b:c.md")).toBeNull();
  });

  it("names a legacy path unjudged, so no caller takes it for a checked one", () => {
    // The read handler confines it, as before; the name says it has to.
    expect(parseLegacyMemoryRef("s:../outside.md")).toEqual({ space: "s", unjudgedPath: "../outside.md" });
    for (const input of ["notes:../../etc/passwd", "fold:docs ../../etc/passwd:1-9"]) {
      const parsed = parseMemorySpaceRef(input);
      expect(parsed, input).toMatchObject({ ok: true, form: "legacy", legacy: { unjudgedPath: "../../etc/passwd" } });
      expect(parsed.ok && parsed.form === "legacy" && "path" in parsed.legacy, input).toBe(false);
    }
  });

  it("reads a row id untrimmed, and only with a fold: source", () => {
    expect(parseLegacyFoldRowId("fold:docs a.md:1-9")).toEqual({
      source: "fold:docs",
      unjudgedPath: "a.md",
      lines: "1-9",
    });
    expect(parseLegacyFoldRowId("/data/workspaces/docs/a.md:1-9")).toBeNull();
    expect(parseLegacyFoldRowId(" fold:docs a.md")).toBeNull();
    // Search mints the id; a path that ends in a space keeps it.
    expect(parseLegacyFoldRowId("fold:docs a.md ")).toEqual({ source: "fold:docs", unjudgedPath: "a.md " });
  });

  it("reads a row id the same way in both parsers, whatever whitespace surrounds it", () => {
    for (const input of [
      "fold:docs a.md:1-9",
      " fold:docs a.md",
      "fold:docs a.md ",
      "\tfold:docs a.md:1-9",
      "fold:docs a.md:1-9\n",
      "fold:docs a.md:1-9 ",
    ]) {
      const row = parseLegacyFoldRowId(input);
      const parsed = parseMemorySpaceRef(input);
      const viaRef = parsed.ok && parsed.form === "legacy" && parsed.legacy.form === "fold-row" ? parsed.legacy : null;
      expect(
        viaRef ? { source: viaRef.source, unjudgedPath: viaRef.unjudgedPath, lines: viaRef.lines } : null,
        JSON.stringify(input),
      ).toEqual(row ? { source: row.source, unjudgedPath: row.unjudgedPath, lines: row.lines } : null);
    }
  });

  it("writes a Fold source's tag as fold:<slug>", () => {
    expect(legacyFoldTag("docs-vgeipx2t")).toBe("fold:docs-vgeipx2t");
  });
});
