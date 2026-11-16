/**
 * The one unsandboxed answer the read route gives is a verified PDF (Frank,
 * 2026-11-16): stored as a PDF by the take AND starting `%PDF-` in the very
 * bytes served. Neither alone is enough, and a name never is.
 */

import { describe, expect, it } from "vitest";
import { isViewablePdf, startsLikePdf } from "./pdf.js";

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
