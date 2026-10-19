/**
 * One "Download as PDF" conversion, once the route has authorised the caller
 * and located the file: the plan (`pdf-export-plan.ts`), then the converter it
 * names, each in its own work directory with its own deadline. The work
 * directory is removed only once the converter has stopped: LibreOffice's run
 * settles after its process group has exited, and the Chromium render after
 * the browser has closed, timeout or not.
 */
import { rm } from "node:fs/promises";
import { extname } from "node:path";
import { OFFICE_MODULES, officeModulesOf, type OfficeModule } from "../../infra/system-soffice.js";
import { withTimeout } from "../../infra/timeout.js";
import type { HtmlPdfInput, PaperSize } from "../../workspaces/pdf-export/html-pdf-types.js";
import type { OfficePdfInput } from "../../workspaces/pdf-export/office-pdf.js";
import { planPdfExport, type PdfConverters } from "../../workspaces/pdf-export/pdf-export-plan.js";
import {
  readWorkspaceBytes,
  workspaceAssetResolver,
  type LocatedFile,
  type SignedAssetReader,
} from "./workspace-pdf-assets.js";

export type WorkspacePdfLimits = {
  maxBodyBytes: number;
  maxHtmlBytes: number;
  /** An Office source; the PowerPoint preview keeps its own cap. */
  maxSourceBytes: number;
  maxAssets: number;
  maxAssetBytes: number;
  maxAssetBytesTotal: number;
  documentTimeoutMs: number;
  officeTimeoutMs: number;
  maxConcurrent: number;
};

export type WorkspacePdfConverterDeps = {
  /** The workspace and path a signed workspace-file link was signed for, or null. */
  signedAsset: SignedAssetReader;
  createWorkDir: () => Promise<string>;
  sofficePath: () => string | undefined;
  chromiumPath: () => Promise<string | undefined>;
  renderHtml: (input: HtmlPdfInput) => Promise<Buffer>;
  convertOffice: (input: OfficePdfInput) => Promise<Buffer>;
  renderPowerPoint: (absolutePath: string) => Promise<Buffer>;
  limits: WorkspacePdfLimits;
};

export type PdfRequest = { workspaceId: string; path: string; html?: string; paper: PaperSize };

export type PdfConversion =
  | { kind: "pdf"; converter: "powerpoint" | "office" | "document"; pdf: Buffer }
  | { kind: "refused"; status: 400 | 404 | 413 | 503; message: string };

/** What this host can convert with, read afresh each time so a converter installed after boot counts. */
export async function hostConverters(deps: WorkspacePdfConverterDeps): Promise<PdfConverters> {
  const soffice = deps.sofficePath();
  const none = Object.fromEntries(OFFICE_MODULES.map((module) => [module, false])) as Record<OfficeModule, boolean>;
  return { chromium: (await deps.chromiumPath()) !== undefined, office: soffice ? officeModulesOf(soffice) : none };
}

async function inWorkDir<T>(deps: WorkspacePdfConverterDeps, run: (workDir: string) => Promise<T>): Promise<T> {
  const workDir = await deps.createWorkDir();
  try {
    return await run(workDir);
  } finally {
    await rm(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
  }
}

async function renderDocument(
  deps: WorkspacePdfConverterDeps,
  request: PdfRequest & { html: string },
  file: LocatedFile & { ok: true },
  executablePath: string,
): Promise<Buffer> {
  const { limits } = deps;
  const resolveAsset = workspaceAssetResolver({
    workspaceId: request.workspaceId,
    realRoot: file.realRoot,
    signedAsset: deps.signedAsset,
    maxAssetBytes: limits.maxAssetBytes,
  });
  return inWorkDir(deps, async (workDir) => {
    let render: Promise<Buffer> | undefined;
    try {
      return await withTimeout(
        (signal) =>
          (render = deps.renderHtml({
            html: request.html,
            executablePath,
            workDir,
            resolveAsset,
            maxAssets: limits.maxAssets,
            maxAssetBytesTotal: limits.maxAssetBytesTotal,
            paper: request.paper,
            signal,
          })),
        { timeoutMs: limits.documentTimeoutMs, label: "PDF rendering" },
      );
    } finally {
      // The deadline answers at once; the browser may still be closing.
      await render?.catch(() => undefined);
    }
  });
}

export async function convertWorkspaceFile(
  deps: WorkspacePdfConverterDeps,
  request: PdfRequest,
  file: LocatedFile & { ok: true },
): Promise<PdfConversion> {
  const { limits } = deps;
  const plan = planPdfExport(file.fileName, request.html !== undefined, await hostConverters(deps));
  if (plan.kind === "refused") {
    return plan;
  }
  if (plan.kind === "powerpoint") {
    return { kind: "pdf", converter: "powerpoint", pdf: await deps.renderPowerPoint(file.absolutePath) };
  }
  if (plan.kind === "office") {
    const sofficePath = deps.sofficePath();
    if (file.size > limits.maxSourceBytes) {
      return { kind: "refused", status: 413, message: "This file is too large to convert" };
    }
    const source = await readWorkspaceBytes(file.realRoot, file.absolutePath, limits.maxSourceBytes);
    if (!source || !sofficePath) {
      return { kind: "refused", status: 404, message: "File not found" };
    }
    const extension = extname(file.fileName).toLowerCase();
    const pdf = await inWorkDir(deps, (workDir) =>
      deps.convertOffice({ source, extension, workDir, sofficePath, timeoutMs: limits.officeTimeoutMs }),
    );
    return { kind: "pdf", converter: "office", pdf };
  }
  const executablePath = await deps.chromiumPath();
  if (!executablePath || request.html === undefined) {
    return { kind: "refused", status: 503, message: "Chromium is not installed on this host" };
  }
  const pdf = await renderDocument(deps, { ...request, html: request.html }, file, executablePath);
  return { kind: "pdf", converter: "document", pdf };
}
