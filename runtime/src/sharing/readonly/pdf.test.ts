/**
 * The one unsandboxed answer the read route gives is a verified PDF (Frank,
 * 2026-11-16): stored as a PDF by the take AND starting `%PDF-` in the very
 * bytes served. Neither alone is enough, and a name never is. Its mask works
 * on its bytes and keeps its length, so it still opens.
 */

import { describe, expect, it } from "vitest";
import { isViewablePdf, maskPdfBytes, startsLikePdf } from "./pdf.js";

const PDF = Buffer.concat([Buffer.from("%PDF-1.7\n%"), Buffer.from([0xe2, 0xe3, 0xcf, 0xd3, 0x0a])]);

describe("a verified PDF", () => {
  it("is a stored PDF whose bytes start %PDF-", () => {
    expect(startsLikePdf(PDF)).toBe(true);
    expect(isViewablePdf({ mimeType: "application/pdf" }, PDF)).toBe(true);
  });

  it("is not a stored PDF whose bytes are something else", () => {
    expect(isViewablePdf({ mimeType: "application/pdf" }, Buffer.from("<html><script>alert(1)</script>"))).toBe(false);
    expect(isViewablePdf({ mimeType: "application/pdf" }, Buffer.from("%PDF"))).toBe(false);
    expect(isViewablePdf({ mimeType: "application/pdf" }, Buffer.alloc(0))).toBe(false);
  });

  it("is not a file of another type that starts like one", () => {
    for (const mimeType of ["text/plain", "application/octet-stream", "image/png"]) {
      expect(isViewablePdf({ mimeType }, PDF), mimeType).toBe(false);
    }
    expect(isViewablePdf(undefined, PDF)).toBe(false);
  });
});

describe("a PDF's mask", () => {
  const values = ["sk-live-short-0123", "sk-live-short-0123-and-longer"]; // secret-scan-ok: made-up values

  it("replaces each stored secret's bytes with as many *, longest first, and keeps the file's length", () => {
    const pdf = Buffer.concat([
      PDF,
      Buffer.from("BT (sk-live-short-0123-and-longer) Tj ET\nBT (sk-live-short-0123) Tj ET\n"), // secret-scan-ok: made-up values
    ]);
    const masked = maskPdfBytes(pdf, values);
    expect(masked.length).toBe(pdf.length);
    expect(masked.subarray(0, PDF.length).equals(PDF)).toBe(true);
    expect(masked.subarray(PDF.length).toString("latin1")).toBe(
      `BT (${"*".repeat(29)}) Tj ET\nBT (${"*".repeat(18)}) Tj ET\n`,
    );
    // The input is left as it was.
    expect(pdf.includes(Buffer.from(values[0] ?? ""))).toBe(true);
  });

  it("finds a secret by its UTF-8 bytes, and leaves a PDF with nothing stored as it is", () => {
    const pdf = Buffer.concat([PDF, Buffer.from("(clé-secrète-9876)")]);
    const masked = maskPdfBytes(pdf, ["clé-secrète-9876"]);
    expect(masked.length).toBe(pdf.length);
    expect(masked.includes(Buffer.from("clé-secrète-9876"))).toBe(false);
    expect(maskPdfBytes(pdf, []).equals(pdf)).toBe(true);
  });
});
