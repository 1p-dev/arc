import { describe, expect, it } from "vitest";
import { extractPdfContent } from "./pdf-extract.js";

// Builds a minimal but fully valid PDF (correct stream lengths, xref offsets
// and trailer) with one Helvetica text line per page. Byte-exact fixtures let
// these tests assert the extraction round-trip down to the final character.
function buildPdf(params: { lines: string[]; fontSize?: number; pageWidth?: number; x?: number }): Buffer {
  const { lines, fontSize = 12, pageWidth = 612, x = 72 } = params;
  const escape = (text: string) => text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

  const pageCount = lines.length;
  const objects: string[] = [];
  const catalogId = 1;
  const pagesId = 2;
  const fontId = 3;
  const firstPageId = 4;
  const kids = lines.map((_, i) => `${firstPageId + i * 2} 0 R`).join(" ");
  objects.push(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`);
  objects.push(`<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`);
  for (let i = 0; i < pageCount; i++) {
    const contentId = firstPageId + i * 2 + 1;
    const stream = `BT /F1 ${fontSize} Tf ${x} 720 Td (${escape(lines[i])}) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${pageWidth} 792] ` +
        `/Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }

  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefStart = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) {
    out += `${String(off).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\n`;
  out += `startxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const extract = (buffer: Buffer) => extractPdfContent({ buffer, maxPages: 20, maxPixels: 4_000_000, minTextChars: 1 });

// The exact line from the shakedown-20260816-2000 Media probe that first
// reported oc_pdf "dropping" trailing characters.
const SHAKEDOWN_LINE = "SHAKEDOWN 20260816 2000: cobalt hummingbird and orange star.";

describe("extractPdfContent round-trip", () => {
  it("returns single-page text byte-exact, including the final character", async () => {
    const { text, images } = await extract(buildPdf({ lines: [SHAKEDOWN_LINE] }));
    expect(text).toBe(SHAKEDOWN_LINE);
    expect(text.endsWith("star.")).toBe(true);
    expect(images).toEqual([]);
  });

  it("returns multi-page text byte-exact, one page per paragraph", async () => {
    const lines = [
      "Page one: alpha bravo charlie delta echo foxtrot golf.",
      "Page two: hotel india juliett kilo lima mike november.",
    ];
    const { text } = await extract(buildPdf({ lines }));
    expect(text).toBe(lines.join("\n\n"));
  });

  it("round-trips text with escaped parentheses and backslashes", async () => {
    const line = "Totals (net) come to \\90 exactly (per invoice).";
    const { text } = await extract(buildPdf({ lines: [line] }));
    expect(text).toBe(line);
  });

  // Documents the boundary behaviour behind the shakedown finding: pdf.js
  // getTextContent skips glyphs positioned outside the page viewBox, so text
  // that overflows the page edge is not extracted -- matching what a viewer
  // renders. The probe's 18pt line was ~551pt wide from x=72 on a 612pt page,
  // pushing the final "r." past the right edge. If this assertion ever fails
  // because the full line comes back, the upstream pdf.js contract changed.
  it("omits glyphs that overflow the page edge, matching rendered visibility", async () => {
    const { text } = await extract(buildPdf({ lines: [SHAKEDOWN_LINE], fontSize: 18 }));
    expect(text).toBe("SHAKEDOWN 20260816 2000: cobalt hummingbird and orange sta");
  });

  it("keeps the same 18pt line intact when the page is wide enough", async () => {
    const { text } = await extract(buildPdf({ lines: [SHAKEDOWN_LINE], fontSize: 18, pageWidth: 700 }));
    expect(text).toBe(SHAKEDOWN_LINE);
  });

  it("renders multi-page PDFs to PNG images when extracted text is below minTextChars", async () => {
    const lines = ["Short p1", "Short p2"];
    let imageError: unknown;
    const { text, images } = await extractPdfContent({
      buffer: buildPdf({ lines }),
      maxPages: 20,
      maxPixels: 1_000_000,
      minTextChars: 10_000,
      onImageExtractionError: (err) => {
        imageError = err;
      },
    });
    expect(text).toBe(lines.join("\n\n"));
    expect(imageError).toBeUndefined();
    expect(images).toHaveLength(2);
    for (const img of images) {
      expect(img.type).toBe("image");
      expect(img.mimeType).toBe("image/png");
      const raw = Buffer.from(img.data, "base64");
      expect(raw.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    }
  });
});
