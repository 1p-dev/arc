/**
 * `/__jobs__/workspace-pdf`: a workspace file as a PDF, for the file menu's
 * "Download as PDF" (operator, 2026-10-19).
 *
 *   GET   what converts on this host (`pdfExportCapabilities`), so the menu
 *         offers the item only where it works and says what is missing.
 *   POST  `{ workspaceId, path, html?, paper? }` answers the PDF as an
 *         attachment named after the file. Office and OpenDocument files go
 *         through LibreOffice, PowerPoint included, each from a copy read
 *         under the size cap; everything else is the print document the UI built
 *         for Print (`html`), rendered by Chromium with only the document's
 *         own signed workspace assets answered (`./workspace-pdf-convert.ts`).
 *
 * Operator only. The caller is authorised by its `Authorization` header alone,
 * the runtime token or a paired device's operator token: a signed file link,
 * which an agent can come to hold, never starts a conversion. Each conversion
 * has a deadline, a size limit and its own work directory; at most
 * `maxConcurrent` run at once.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname } from "node:path";
import { readJsonBodyWithLimit } from "../../infra/http-body.js";
import { createManagedTempDir } from "../../infra/managed-temp.js";
import { resolveSystemSoffice } from "../../infra/system-soffice.js";
import { TimeoutError } from "../../infra/timeout.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { convertOfficeToPdf } from "../../workspaces/pdf-export/office-pdf.js";
import { pdfExportCapabilities } from "../../workspaces/pdf-export/pdf-export-plan.js";
import { buildContentDisposition } from "./content-disposition.js";
import { locateWorkspaceFile, type LocatedFile } from "./workspace-pdf-assets.js";
import {
  convertWorkspaceFile,
  hostConverters,
  type PdfRequest,
  type WorkspacePdfConverterDeps,
  type WorkspacePdfLimits,
} from "./workspace-pdf-convert.js";

const log = createSubsystemLogger("workspace-pdf");

export const WORKSPACE_PDF_PATH = "/__jobs__/workspace-pdf";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Expose-Headers": "Content-Disposition, Content-Length",
};

export const DEFAULT_WORKSPACE_PDF_LIMITS: WorkspacePdfLimits = {
  maxBodyBytes: 24 * 1024 * 1024,
  maxHtmlBytes: 16 * 1024 * 1024,
  maxSourceBytes: 64 * 1024 * 1024,
  maxAssets: 256,
  maxAssetBytes: 32 * 1024 * 1024,
  maxAssetBytesTotal: 128 * 1024 * 1024,
  documentTimeoutMs: 60_000,
  officeTimeoutMs: 120_000,
  maxConcurrent: 2,
};

export type WorkspacePdfRouteDeps = WorkspacePdfConverterDeps & {
  /** The header-only operator check (`checkBearerAuth` in the handler). */
  authorize: (req: IncomingMessage) => boolean;
  workspaceRoot: (workspaceId: string) => Promise<string | null>;
};

function parseRequest(value: unknown): PdfRequest | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const { workspaceId, path, html, paper } = value as Record<string, unknown>;
  if (typeof workspaceId !== "string" || !workspaceId || typeof path !== "string" || !path) {
    return null;
  }
  if (
    (html !== undefined && typeof html !== "string") ||
    (paper !== undefined && paper !== "a4" && paper !== "letter")
  ) {
    return null;
  }
  return { workspaceId, path, html, paper: paper ?? "a4" };
}

function text(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, {
    ...CORS_HEADERS,
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(message);
}

const LOCATE_REFUSALS = { 400: "Not a file", 403: "Forbidden", 404: "File not found" } as const;

export function createWorkspacePdfRoute(
  deps: WorkspacePdfRouteDeps,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const { limits } = deps;
  let running = 0;

  /** The parsed request and the file it names, or null once a refusal has been answered. */
  async function acceptRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<{ request: PdfRequest; file: LocatedFile & { ok: true } } | null> {
    const body = await readJsonBodyWithLimit(req, { maxBytes: limits.maxBodyBytes, emptyObjectOnEmpty: false });
    if (!body.ok) {
      const tooLarge = body.code === "PAYLOAD_TOO_LARGE";
      text(res, tooLarge ? 413 : 400, tooLarge ? "This document is too large to convert" : "Invalid request");
      return null;
    }
    const request = parseRequest(body.value);
    if (!request) {
      text(res, 400, "Expected workspaceId, path and an optional html and paper");
      return null;
    }
    if (request.html !== undefined && Buffer.byteLength(request.html) > limits.maxHtmlBytes) {
      text(res, 413, "This document is too large to convert");
      return null;
    }
    const root = await deps.workspaceRoot(request.workspaceId);
    if (!root) {
      text(res, 404, "Workspace not found");
      return null;
    }
    const file = await locateWorkspaceFile(root, request.path);
    if (!file.ok) {
      text(res, file.status, LOCATE_REFUSALS[file.status]);
      return null;
    }
    return { request, file };
  }

  async function convertAndAnswer(res: ServerResponse, request: PdfRequest, file: LocatedFile & { ok: true }) {
    const startedAt = Date.now();
    const extension = extname(file.fileName).toLowerCase();
    try {
      const result = await convertWorkspaceFile(deps, request, file);
      if (result.kind === "refused") {
        text(res, result.status, result.message);
        return;
      }
      log.info("workspace file converted to PDF", {
        evt: "workspace-pdf-converted",
        converter: result.converter,
        extension,
        bytes: result.pdf.length,
        ms: Date.now() - startedAt,
      });
      res.writeHead(200, {
        ...CORS_HEADERS,
        "Content-Type": "application/pdf",
        "Content-Length": String(result.pdf.length),
        "Content-Disposition": buildContentDisposition(
          `${basename(file.fileName, extname(file.fileName))}.pdf`,
          "attachment",
        ),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(result.pdf);
    } catch (error) {
      const timedOut = TimeoutError.is(error);
      log.warn("workspace file did not convert to PDF", {
        evt: "workspace-pdf-failed",
        extension,
        reason: timedOut ? "timeout" : "error",
        ms: Date.now() - startedAt,
      });
      text(res, timedOut ? 504 : 502, timedOut ? "The conversion took too long" : "The conversion failed");
    }
  }

  async function handlePost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // The slot is taken before the body is read, so the cap bounds what is buffered as well as what converts.
    if (running >= limits.maxConcurrent) {
      text(res, 503, "Other conversions are running; try again shortly", { "Retry-After": "5" });
      return;
    }
    running += 1;
    try {
      const accepted = await acceptRequest(req, res);
      if (accepted) {
        await convertAndAnswer(res, accepted.request, accepted.file);
      }
    } finally {
      running -= 1;
    }
  }

  return async function handleWorkspacePdf(req, res) {
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }
    if (!deps.authorize(req)) {
      text(res, 401, "Unauthorized", { "WWW-Authenticate": "Bearer" });
      return;
    }
    if (req.method === "GET") {
      res.writeHead(200, { ...CORS_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(pdfExportCapabilities(await hostConverters(deps))));
      return;
    }
    if (req.method !== "POST") {
      text(res, 405, "Use GET or POST", { Allow: "GET, POST, OPTIONS" });
      return;
    }
    await handlePost(req, res);
  };
}

// playwright-core loads only once a conversion or a capability check needs it.
let chromiumPdf: Promise<typeof import("../../workspaces/pdf-export/chromium-pdf.runtime.js")> | undefined;
function loadChromiumPdf(): Promise<typeof import("../../workspaces/pdf-export/chromium-pdf.runtime.js")> {
  chromiumPdf ??= import("../../workspaces/pdf-export/chromium-pdf.runtime.js");
  return chromiumPdf;
}

/** The route's production wiring; the handler adds its own authorisation, link check and workspace lookup. */
export function defaultWorkspacePdfDeps(
  host: Pick<WorkspacePdfRouteDeps, "authorize" | "signedAsset" | "workspaceRoot">,
): WorkspacePdfRouteDeps {
  return {
    ...host,
    createWorkDir: () => createManagedTempDir("workspace-pdf"),
    sofficePath: () => resolveSystemSoffice(),
    chromiumPath: async () => (await loadChromiumPdf()).resolvePdfChromium(),
    renderHtml: async (input) => (await loadChromiumPdf()).renderHtmlToPdf(input),
    convertOffice: convertOfficeToPdf,
    limits: DEFAULT_WORKSPACE_PDF_LIMITS,
  };
}
