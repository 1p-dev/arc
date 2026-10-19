import { isTextMime } from "@/lib/file-mime";
import type { PdfCapabilities } from "@/lib/workspace-pdf";

/**
 * Which of Print and "Download as PDF" a previewed file's menu offers, and in
 * what state, from its name and type and what the host can convert. No I/O.
 *
 * - Print: the files that print well from their own content (rendered
 *   Markdown, an HTML page, a picture, a text or code file), once loaded.
 * - Download as PDF: the same files through the runtime's Chromium, the
 *   Office and OpenDocument files through its LibreOffice, and a PDF as it is.
 *   Where the host lacks the converter the item stays, disabled, saying what
 *   is missing; where the host cannot be asked, it is left out.
 */

export type PrintKind = "markdown" | "html" | "image" | "text";
export type ExportKind = PrintKind | "pdf" | "office";

export type ExportMenu = {
  kind: ExportKind | null;
  print: boolean;
  pdf: { available: boolean; hint?: string } | null;
};

export function extensionOf(fileName: string): string {
  const name = fileName.split("/").pop() ?? fileName;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

/**
 * The file's export kind. By name first: a PowerPoint deck previews as a PDF
 * (its mime here is the preview's), and until the host's Office list is known
 * an Office file is nothing.
 */
export function exportKindFor(fileName: string, mimeType: string, officeExtensions: readonly string[]): ExportKind | null {
  const extension = extensionOf(fileName);
  if (extension && officeExtensions.includes(extension)) return "office";
  if (extension === ".pdf") return "pdf";
  const mime = mimeType.split(";")[0].trim().toLowerCase();
  if (mime === "text/markdown") return "markdown";
  if (mime === "text/html" || /\.html?$/i.test(fileName)) return "html";
  if (mime.startsWith("image/")) return "image";
  if (isTextMime(mime)) return "text";
  return null;
}

export function isPrintKind(kind: ExportKind | null): kind is PrintKind {
  return kind === "markdown" || kind === "html" || kind === "image" || kind === "text";
}

/** "LibreOffice Writer" reads as "needs Writer": the menu is narrow, and LibreOffice itself keeps its name. */
function needsHint(needs: string | undefined): string | undefined {
  return needs ? `needs ${needs.replace(/^LibreOffice (?=\S)/, "")}` : undefined;
}

export function exportMenuFor(options: {
  fileName: string;
  mimeType: string;
  /** The file's content is loaded and shown (not loading, failed or being edited). */
  ready: boolean;
  /** Undefined while being asked; null when the host could not be asked. */
  capabilities: PdfCapabilities | null | undefined;
}): ExportMenu {
  const { capabilities } = options;
  const kind = exportKindFor(options.fileName, options.mimeType, Object.keys(capabilities?.office ?? {}));
  if (kind === "pdf") return { kind, print: false, pdf: { available: true } };
  if (kind === "office") {
    const state = capabilities?.office[extensionOf(options.fileName)];
    return { kind, print: false, pdf: state ? { available: state.available, hint: needsHint(state.needs) } : null };
  }
  if (!isPrintKind(kind) || !options.ready) return { kind, print: false, pdf: null };
  return {
    kind,
    print: true,
    pdf: capabilities
      ? { available: capabilities.document.available, hint: needsHint(capabilities.document.needs) }
      : null,
  };
}
