/**
 * Which converter turns a workspace file into a PDF, decided from its name
 * and what this host has installed; no I/O. The UI reads the same table
 * through `pdfExportCapabilities` to show "Download as PDF" only where it
 * works, and to say what is missing where it does not.
 */
import { extname } from "node:path";
import { OFFICE_MODULES, type OfficeModule } from "../../infra/system-soffice.js";
import { isPowerPointPath } from "../pptx-preview.js";
import { OFFICE_EXTENSION_MODULES, officeModuleFor } from "./office-pdf.js";

export type PdfConverters = {
  /** A Chromium is installed: print documents (Markdown, HTML, text, code, pictures) convert. */
  chromium: boolean;
  /** Which LibreOffice applications are installed; all false without LibreOffice. */
  office: Record<OfficeModule, boolean>;
};

export type PdfExportPlan =
  | { kind: "powerpoint" }
  | { kind: "office"; module: OfficeModule }
  | { kind: "document" }
  | { kind: "refused"; status: 400 | 503; message: string };

const OFFICE_MODULE_NAMES: Record<OfficeModule, string> = {
  writer: "LibreOffice Writer",
  calc: "LibreOffice Calc",
  impress: "LibreOffice Impress",
  draw: "LibreOffice Draw",
};

function missingOffice(converters: PdfConverters, module: OfficeModule): string {
  // With no application at all, LibreOffice itself is what is missing.
  return OFFICE_MODULES.some((name) => converters.office[name]) ? OFFICE_MODULE_NAMES[module] : "LibreOffice";
}

export function planPdfExport(fileName: string, hasDocument: boolean, converters: PdfConverters): PdfExportPlan {
  if (extname(fileName).toLowerCase() === ".pdf") {
    return { kind: "refused", status: 400, message: "This file is already a PDF" };
  }
  const module = officeModuleFor(fileName);
  if (module) {
    if (!converters.office[module]) {
      return {
        kind: "refused",
        status: 503,
        message: `${missingOffice(converters, module)} is not installed on this host`,
      };
    }
    return isPowerPointPath(fileName) ? { kind: "powerpoint" } : { kind: "office", module };
  }
  if (!hasDocument) {
    return { kind: "refused", status: 400, message: "This file converts from its print document, which was not sent" };
  }
  if (!converters.chromium) {
    return { kind: "refused", status: 503, message: "Chromium is not installed on this host" };
  }
  return { kind: "document" };
}

/** What the UI's file menu reads: whether print documents convert, and each Office extension's state. */
export type PdfExportCapabilities = {
  document: { available: boolean; needs?: string };
  office: Record<string, { available: boolean; needs?: string }>;
};

export function pdfExportCapabilities(converters: PdfConverters): PdfExportCapabilities {
  const office: PdfExportCapabilities["office"] = {};
  for (const [extension, module] of Object.entries(OFFICE_EXTENSION_MODULES)) {
    office[extension] = converters.office[module]
      ? { available: true }
      : { available: false, needs: missingOffice(converters, module) };
  }
  return {
    document: converters.chromium ? { available: true } : { available: false, needs: "Chromium" },
    office,
  };
}
