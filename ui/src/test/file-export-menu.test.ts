import { describe, expect, it } from "vitest";
import { exportMenuFor } from "@/components/right-panel/file-export-menu";
import type { PdfCapabilities } from "@/lib/workspace-pdf";

/**
 * Which of Print and "Download as PDF" a previewed file's menu shows, per file
 * type and per host (file-export-menu.ts).
 */

const office = (available: boolean, needs?: string) => (available ? { available } : { available, needs });

const everything: PdfCapabilities = {
  document: { available: true },
  office: {
    ".docx": office(true),
    ".xlsx": office(true),
    ".pptx": office(true),
    ".odt": office(true),
    ".ods": office(true),
    ".odp": office(true),
    ".rtf": office(true),
  },
};

/** A host like mai on 2026-10-19: Impress and Draw but no Writer or Calc. */
const impressOnly: PdfCapabilities = {
  document: { available: true },
  office: {
    ".docx": office(false, "LibreOffice Writer"),
    ".xlsx": office(false, "LibreOffice Calc"),
    ".pptx": office(true),
    ".odp": office(true),
  },
};

const noConverters: PdfCapabilities = {
  document: { available: false, needs: "Chromium" },
  office: { ".docx": office(false, "LibreOffice") },
};

describe("the previewed file's export items", () => {
  it.each([
    ["notes.md", "text/markdown", "markdown"],
    ["page.html", "text/html", "html"],
    ["photo.png", "image/png", "image"],
    ["diagram.svg", "image/svg+xml", "image"],
    ["main.ts", "text/x-typescript", "text"],
    ["data.json", "application/json", "text"],
    ["table.csv", "text/csv", "text"],
    ["Dockerfile", "text/plain", "text"],
  ])("offers Print and Download as PDF for %s", (fileName, mimeType, kind) => {
    expect(exportMenuFor({ fileName, mimeType, ready: true, capabilities: everything })).toEqual({
      kind,
      print: true,
      pdf: { available: true, hint: undefined },
    });
  });

  it.each([
    ["report.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ["sheet.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    // The pane shows a deck through its PDF preview, so its type there is the preview's.
    ["deck.pptx", "application/pdf"],
    ["notes.odt", "application/vnd.oasis.opendocument.text"],
    ["letter.rtf", "application/rtf"],
  ])("offers only Download as PDF for the Office file %s", (fileName, mimeType) => {
    expect(exportMenuFor({ fileName, mimeType, ready: true, capabilities: everything })).toEqual({
      kind: "office",
      print: false,
      pdf: { available: true, hint: undefined },
    });
  });

  it("offers a PDF its own download as Download as PDF, and no Print", () => {
    expect(exportMenuFor({ fileName: "paper.pdf", mimeType: "application/pdf", ready: true, capabilities: undefined })).toEqual({
      kind: "pdf",
      print: false,
      pdf: { available: true },
    });
  });

  it("says what is missing where the host lacks the converter", () => {
    const docx = exportMenuFor({ fileName: "report.docx", mimeType: "x", ready: true, capabilities: impressOnly });
    expect(docx.pdf).toEqual({ available: false, hint: "needs Writer" });
    const deck = exportMenuFor({ fileName: "deck.pptx", mimeType: "application/pdf", ready: true, capabilities: impressOnly });
    expect(deck.pdf).toEqual({ available: true, hint: undefined });
    const noOffice = exportMenuFor({ fileName: "report.docx", mimeType: "x", ready: true, capabilities: noConverters });
    expect(noOffice.pdf).toEqual({ available: false, hint: "needs LibreOffice" });
    const markdown = exportMenuFor({ fileName: "notes.md", mimeType: "text/markdown", ready: true, capabilities: noConverters });
    expect(markdown).toEqual({ kind: "markdown", print: true, pdf: { available: false, hint: "needs Chromium" } });
  });

  it("leaves Download as PDF out where the host could not be asked, and keeps Print", () => {
    expect(exportMenuFor({ fileName: "notes.md", mimeType: "text/markdown", ready: true, capabilities: null })).toEqual({
      kind: "markdown",
      print: true,
      pdf: null,
    });
    // Until the host's Office list is known, an Office file has no item at all.
    expect(exportMenuFor({ fileName: "deck.pptx", mimeType: "application/pdf", ready: true, capabilities: undefined })).toEqual({
      kind: null,
      print: false,
      pdf: null,
    });
  });

  it("offers nothing for a file that is still loading, being edited or failed, nor for one that does not convert", () => {
    expect(exportMenuFor({ fileName: "notes.md", mimeType: "text/markdown", ready: false, capabilities: everything })).toEqual({
      kind: "markdown",
      print: false,
      pdf: null,
    });
    for (const [fileName, mimeType] of [
      ["archive.zip", "application/zip"],
      ["clip.mp4", "video/mp4"],
      ["song.mp3", "audio/mpeg"],
    ]) {
      expect(exportMenuFor({ fileName, mimeType, ready: true, capabilities: everything })).toEqual({
        kind: null,
        print: false,
        pdf: null,
      });
    }
  });
});
