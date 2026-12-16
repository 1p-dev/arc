/** @vitest-environment jsdom */

import { render, screen, waitFor } from "@testing-library/react";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import * as XLSX from "xlsx";

// Vitest loads mammoth's Node entry (which expects `{ buffer }`), while Vite's browser
// bundle loads mammoth.browser.js (which takes `{ arrayBuffer }`). Bridge only the input
// wrapper so the test exercises the real mammoth DOCX parser end to end.
vi.mock("mammoth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("mammoth") & { default?: typeof import("mammoth") }>();
  const real = actual.default ?? actual;
  const convertToHtml = (input: { arrayBuffer?: ArrayBuffer; buffer?: Buffer }, options?: unknown) =>
    real.convertToHtml(
      input.arrayBuffer && !input.buffer ? ({ buffer: Buffer.from(input.arrayBuffer) } as never) : (input as never),
      options as never,
    );
  return {
    ...actual,
    convertToHtml,
    default: {
      ...real,
      convertToHtml,
    },
  };
});

import FileViewer from "@/components/workspace/FileViewer";
import { sanitizePreviewHtml } from "@/lib/sanitize-preview-html";

const PNG_1X1_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function buildMinimalDocxBase64(bodyXml: string, relsExtra = ""): string {
  const files = {
    "[Content_Types].xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        "</Types>",
    ),
    "_rels/.rels": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        "</Relationships>",
    ),
    "word/_rels/document.xml.rels": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        relsExtra +
        "</Relationships>",
    ),
    "word/document.xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        `<w:body>${bodyXml}</w:body>` +
        "</w:document>",
    ),
  };
  const zipped = zipSync(files);
  let binary = "";
  for (const byte of zipped) binary += String.fromCharCode(byte);
  return btoa(binary);
}

describe("sanitizePreviewHtml", () => {
  it("strips scripts, event handlers, forms, iframes, styles, SVG, and unsafe URLs", () => {
    const dirty = [
      "<script>window.__pwn = true</script>",
      "<style>body { display: none }</style>",
      '<iframe src="https://evil.example"></iframe>',
      '<form action="https://evil.example"><input name="token" /><button type="submit">Send</button></form>',
      '<svg onload="alert(1)"><script>alert(2)</script></svg>',
      '<p onclick="alert(1)" style="color:red">Safe text</p>',
      '<img src="x" onerror="alert(1)" alt="bad" />',
      '<img src="data:image/svg+xml;base64,PHN2Zy8+" alt="svg-data" />',
      '<img src="data:text/html;base64,PHNjcmlwdD4=" alt="html-data" />',
      '<img src="https://tracker.example/pixel.png" alt="remote" />',
      '<a href="javascript:alert(1)">js-link</a>',
      '<a href="data:text/html,<script>alert(1)</script>">data-link</a>',
      '<a href="https:../../settings">scheme-only</a>',
      '<a href="/settings">internal-link</a>',
      `<img src="${PNG_1X1_DATA_URL}" alt="ok-png" />`,
      '<a href="https://example.com/report">Report</a>',
      '<a href="#footnote-1">1</a>',
    ].join("");

    const clean = sanitizePreviewHtml(dirty);
    const holder = document.createElement("div");
    holder.innerHTML = clean;

    expect(holder.querySelector("script")).toBeNull();
    expect(holder.querySelector("style")).toBeNull();
    expect(holder.querySelector("iframe")).toBeNull();
    expect(holder.querySelector("form")).toBeNull();
    expect(holder.querySelector("input")).toBeNull();
    expect(holder.querySelector("button")).toBeNull();
    expect(holder.querySelector("svg")).toBeNull();

    const p = holder.querySelector("p");
    expect(p?.textContent).toBe("Safe text");
    expect(p?.hasAttribute("onclick")).toBe(false);
    expect(p?.hasAttribute("style")).toBe(false);

    const imgs = Array.from(holder.querySelectorAll("img"));
    const keptSrcs = imgs.map((img) => img.getAttribute("src")).filter(Boolean);
    expect(keptSrcs).toEqual([PNG_1X1_DATA_URL]);
    for (const img of imgs) {
      expect(img.hasAttribute("onerror")).toBe(false);
    }

    const links = Array.from(holder.querySelectorAll("a"));
    const byText = new Map(links.map((a) => [a.textContent, a]));
    expect(byText.get("js-link")?.hasAttribute("href")).toBe(false);
    expect(byText.get("data-link")?.hasAttribute("href")).toBe(false);
    expect(byText.get("scheme-only")?.hasAttribute("href")).toBe(false);
    expect(byText.get("internal-link")?.hasAttribute("href")).toBe(false);
    expect(byText.get("Report")?.getAttribute("href")).toBe("https://example.com/report");
    expect(byText.get("Report")?.getAttribute("target")).toBe("_blank");
    expect(byText.get("Report")?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(byText.get("1")?.getAttribute("href")).toBe("#footnote-1");
  });
});

describe("FileViewer preview sanitization", () => {
  it("renders a real .xlsx spreadsheet while stripping unsafe link schemes and raw markup", async () => {
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([
      ["Item", "Amount"],
      ["Hosting", 42],
    ]);
    ws.A2.l = { Target: "javascript:alert(1)" };
    ws.B1.l = { Target: "https://example.com/pricing" };
    ws.A3 = { t: "s", v: "Note" };
    ws["!ref"] = "A1:B3";
    XLSX.utils.book_append_sheet(wb, ws, "Budget");
    const base64 = XLSX.write(wb, { type: "base64", bookType: "xlsx" }) as string;

    const { container } = render(
      <FileViewer
        content={base64}
        mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        fileName="budget.xlsx"
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Hosting")).toBeInTheDocument();
    });
    expect(screen.getByText("42")).toBeInTheDocument();
    expect(screen.getByText("Note")).toBeInTheDocument();
    expect(container.querySelector("table")).not.toBeNull();
    expect(container.querySelector("form")).toBeNull();
    expect(container.querySelector("input")).toBeNull();

    const unsafeLink = container.querySelector('a[href^="javascript:"]');
    expect(unsafeLink).toBeNull();
    const safeLink = container.querySelector('a[href="https://example.com/pricing"]');
    expect(safeLink).not.toBeNull();
    expect(safeLink?.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("renders a real .docx document while stripping unsafe hyperlink schemes", async () => {
    const base64 = buildMinimalDocxBase64(
      "<w:p><w:r><w:t>Quarterly Summary</w:t></w:r></w:p>" +
        "<w:p>" +
        '<w:hyperlink r:id="rIdBad"><w:r><w:t>Bad Link</w:t></w:r></w:hyperlink>' +
        "<w:r><w:t> </w:t></w:r>" +
        '<w:hyperlink r:id="rIdGood"><w:r><w:t>Good Link</w:t></w:r></w:hyperlink>' +
        "</w:p>",
      '<Relationship Id="rIdBad" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="javascript:alert(1)" TargetMode="External"/>' +
        '<Relationship Id="rIdGood" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/doc" TargetMode="External"/>',
    );

    const { container } = render(
      <FileViewer
        content={base64}
        mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        fileName="summary.docx"
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Quarterly Summary")).toBeInTheDocument();
    });
    expect(screen.getByText("Bad Link")).toBeInTheDocument();
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
    const goodLink = container.querySelector('a[href="https://example.com/doc"]');
    expect(goodLink).not.toBeNull();
    expect(goodLink?.getAttribute("rel")).toBe("noopener noreferrer");
  });
});
