import { FileDown, Printer } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import type { RowAction } from "@/components/RowActionsMenu";
import { rewriteHtmlAssets } from "@/components/workspace/html-asset-urls";
import { useGateway } from "@/gateway/hooks";
import {
  buildPrintDocument,
  collectPageStyles,
  imagePrintBody,
  textPrintBody,
  withPrintStylesheet,
} from "@/lib/print-document";
import { printDocument } from "@/lib/print-frame";
import {
  fetchPdfCapabilities,
  paperForLocale,
  pdfNameFor,
  requestWorkspacePdf,
  saveBlob,
  type PdfCapabilities,
} from "@/lib/workspace-pdf";
import { exportMenuFor, type PrintKind } from "./file-export-menu";
import { renderMarkdownForPrint, type PrintAssets } from "./markdown-print";

export type FileExportSource = {
  workspaceId: string;
  path: string;
  fileName: string;
  mimeType: string;
  /** The decoded text of a text file; empty for one that streams. */
  content: string;
  /** The signed link a streamed file (a picture) is shown from. */
  directUrl?: string;
  assets: PrintAssets;
  /** Loaded, shown and not being edited. */
  ready: boolean;
  /** "Download as PDF" on a PDF: the file itself. */
  downloadOriginal: () => void;
};

/** The print document of a previewed file, the one Print and "Download as PDF" both use (print-document.ts). */
export async function buildFilePrintDocument(kind: PrintKind, source: FileExportSource): Promise<string> {
  const title = source.fileName;
  switch (kind) {
    case "markdown":
      return buildPrintDocument({
        title,
        body: await renderMarkdownForPrint(source.content, source.assets),
        styles: collectPageStyles(),
      });
    case "html": {
      const page = await rewriteHtmlAssets(source.content, source.assets.baseDir, source.assets.resolveAssetUrl).catch(
        () => source.content,
      );
      return withPrintStylesheet(page);
    }
    case "image":
      return buildPrintDocument({ title, body: imagePrintBody(source.directUrl ?? "", title) });
    case "text":
      return buildPrintDocument({ title, body: textPrintBody(source.content) });
  }
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/** Print and "Download as PDF" for the previewed file's menu, as the menu should show them now. */
export function useFileExportActions(source: FileExportSource): RowAction[] {
  const gateway = useGateway();
  const baseUrl = gateway.httpBaseUrl;
  const token = gateway.token; // secret-scan-ok: reads the device token, holds no literal
  const [capabilities, setCapabilities] = useState<PdfCapabilities | null | undefined>(undefined);
  const [making, setMaking] = useState(false);

  useEffect(() => {
    if (!baseUrl || !token) {
      setCapabilities(null);
      return;
    }
    let cancelled = false;
    void fetchPdfCapabilities(baseUrl, token).then((result) => {
      if (!cancelled) setCapabilities(result);
    });
    return () => {
      cancelled = true;
    };
  }, [baseUrl, token]);

  const menu = exportMenuFor({ fileName: source.fileName, mimeType: source.mimeType, ready: source.ready, capabilities });
  const { kind } = menu;

  const print = useCallback(async () => {
    if (kind !== "markdown" && kind !== "html" && kind !== "image" && kind !== "text") return;
    try {
      const origins = baseUrl ? [new URL(baseUrl).origin] : [];
      await printDocument(await buildFilePrintDocument(kind, source), source.fileName, origins);
    } catch (error) {
      toast.error(errorText(error, "The file could not be printed."));
    }
  }, [kind, source, baseUrl]);

  const downloadPdf = useCallback(async () => {
    if (kind === "pdf") {
      source.downloadOriginal();
      return;
    }
    if (!kind || making) return;
    setMaking(true);
    const pending = toast.loading(`Making ${pdfNameFor(source.fileName)}`);
    try {
      const html = kind === "office" ? undefined : await buildFilePrintDocument(kind, source);
      const blob = await requestWorkspacePdf({
        baseUrl,
        token,
        workspaceId: source.workspaceId,
        path: source.path,
        html,
        paper: paperForLocale(),
      });
      saveBlob(blob, pdfNameFor(source.fileName));
      toast.dismiss(pending);
    } catch (error) {
      toast.error(errorText(error, "The PDF could not be made."), { id: pending });
    } finally {
      setMaking(false);
    }
  }, [kind, making, source, baseUrl, token]);

  const actions: RowAction[] = [];
  if (menu.print) {
    actions.push({ key: "print", label: "Print", icon: Printer, onSelect: () => void print() });
  }
  if (menu.pdf) {
    actions.push({
      key: "download-pdf",
      label: "Download as PDF",
      icon: FileDown,
      disabled: !menu.pdf.available || making,
      hint: menu.pdf.available ? undefined : menu.pdf.hint,
      onSelect: () => void downloadPdf(),
    });
  }
  return actions;
}
