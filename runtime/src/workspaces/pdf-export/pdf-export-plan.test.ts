/**
 * Which converter a file goes to, and what the menu is told, from its name and
 * the host's converters (pdf-export-plan.ts).
 */
import { describe, expect, it } from "vitest";
import { pdfExportCapabilities, planPdfExport, type PdfConverters } from "./pdf-export-plan.js";

const everything: PdfConverters = { chromium: true, office: { writer: true, calc: true, impress: true, draw: true } };
const impressOnly: PdfConverters = {
  chromium: true,
  office: { writer: false, calc: false, impress: true, draw: true },
};
const nothing: PdfConverters = { chromium: false, office: { writer: false, calc: false, impress: false, draw: false } };

describe("planPdfExport", () => {
  it.each([
    ["report.docx", false, everything, { kind: "office", module: "writer" }],
    ["NOTES.ODT", false, everything, { kind: "office", module: "writer" }],
    ["letter.rtf", false, everything, { kind: "office", module: "writer" }],
    ["sheet.xlsx", false, everything, { kind: "office", module: "calc" }],
    ["sheet.ods", false, everything, { kind: "office", module: "calc" }],
    ["slides.odp", false, everything, { kind: "office", module: "impress" }],
    ["deck.pptx", false, everything, { kind: "office", module: "impress" }],
    ["deck.ppt", false, everything, { kind: "office", module: "impress" }],
    ["readme.md", true, everything, { kind: "document" }],
    ["page.html", true, everything, { kind: "document" }],
    ["main.ts", true, everything, { kind: "document" }],
    ["photo.png", true, everything, { kind: "document" }],
  ] as const)("sends %s (print document sent: %s) to the right converter", (name, hasDocument, converters, plan) => {
    expect(planPdfExport(name, hasDocument, converters)).toEqual(plan);
  });

  it.each([
    ["already.pdf", true, everything, 400, "This file is already a PDF"],
    ["report.docx", false, impressOnly, 503, "LibreOffice Writer is not installed on this host"],
    ["sheet.xlsx", false, impressOnly, 503, "LibreOffice Calc is not installed on this host"],
    ["report.docx", false, nothing, 503, "LibreOffice is not installed on this host"],
    ["readme.md", false, everything, 400, "This file converts from its print document, which was not sent"],
    ["readme.md", true, nothing, 503, "Chromium is not installed on this host"],
  ] as const)("refuses %s where it cannot convert", (name, hasDocument, converters, status, message) => {
    expect(planPdfExport(name, hasDocument, converters)).toEqual({ kind: "refused", status, message });
  });
});

describe("pdfExportCapabilities", () => {
  it("lists every Office extension with what it needs on a host missing its application", () => {
    const capabilities = pdfExportCapabilities(impressOnly);
    expect(capabilities.document).toEqual({ available: true });
    expect(capabilities.office[".docx"]).toEqual({ available: false, needs: "LibreOffice Writer" });
    expect(capabilities.office[".xlsx"]).toEqual({ available: false, needs: "LibreOffice Calc" });
    expect(capabilities.office[".pptx"]).toEqual({ available: true });
    expect(capabilities.office[".odg"]).toEqual({ available: true });
  });

  it("says Chromium and LibreOffice are missing on a host with neither", () => {
    const capabilities = pdfExportCapabilities(nothing);
    expect(capabilities.document).toEqual({ available: false, needs: "Chromium" });
    expect(Object.values(capabilities.office).every((state) => state.needs === "LibreOffice")).toBe(true);
  });
});
