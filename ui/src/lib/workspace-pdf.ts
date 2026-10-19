/**
 * The runtime's "Download as PDF" route (`/__jobs__/workspace-pdf`,
 * runtime/src/gateway/player-one-http/workspace-pdf-route.ts). Both calls carry
 * the device's token in the Authorization header: the route takes no signed
 * links, so nothing an agent holds can start a conversion.
 */

const WORKSPACE_PDF_ROUTE = "/__jobs__/workspace-pdf";

/** One converter's state on this host; `needs` names what is missing when it is not available. */
export type PdfConverterState = { available: boolean; needs?: string };

/** What converts on this host (`pdfExportCapabilities` in the runtime). */
export type PdfCapabilities = {
  document: PdfConverterState;
  /** By extension, lower case with its dot. */
  office: Record<string, PdfConverterState>;
};

export type PaperSize = "a4" | "letter";

function isState(value: unknown): value is PdfConverterState {
  if (typeof value !== "object" || value === null) return false;
  const state = value as Record<string, unknown>;
  return typeof state.available === "boolean" && (state.needs === undefined || typeof state.needs === "string");
}

function parseCapabilities(value: unknown): PdfCapabilities | null {
  if (typeof value !== "object" || value === null) return null;
  const { document, office } = value as Record<string, unknown>;
  if (!isState(document) || typeof office !== "object" || office === null) return null;
  const parsed: Record<string, PdfConverterState> = {};
  for (const [extension, state] of Object.entries(office)) {
    if (isState(state)) parsed[extension.toLowerCase()] = state;
  }
  return { document, office: parsed };
}

const cache = new Map<string, Promise<PdfCapabilities | null>>();

/**
 * What converts on the host behind `baseUrl`, asked once per page load. Null
 * when the route cannot be reached (an older runtime, a network fault): the
 * menu then leaves the item out.
 */
export function fetchPdfCapabilities(baseUrl: string, token: string): Promise<PdfCapabilities | null> {
  const key = `${baseUrl}\n${token}`;
  let pending = cache.get(key);
  if (!pending) {
    pending = fetch(new URL(WORKSPACE_PDF_ROUTE, baseUrl).toString(), { headers: { Authorization: `Bearer ${token}` } })
      .then(async (res) => (res.ok ? parseCapabilities(await res.json()) : null))
      .catch(() => null);
    // A failed probe is asked again next time rather than remembered.
    void pending.then((result) => {
      if (!result) cache.delete(key);
    });
    cache.set(key, pending);
  }
  return pending;
}

/** Test-only: forget what was asked. */
export function resetPdfCapabilitiesCache(): void {
  cache.clear();
}

/** The paper the operator's locale prints on: Letter in North America and the Philippines, A4 elsewhere. */
export function paperForLocale(locale: string = navigator.language): PaperSize {
  const region = (() => {
    try {
      return new Intl.Locale(locale).maximize().region;
    } catch {
      return undefined;
    }
  })();
  return region && ["US", "CA", "MX", "PH"].includes(region) ? "letter" : "a4";
}

/** The file as a PDF, or an error carrying the route's own explanation. */
export async function requestWorkspacePdf(options: {
  baseUrl: string;
  token: string;
  workspaceId: string;
  path: string;
  html?: string;
  paper: PaperSize;
}): Promise<Blob> {
  const res = await fetch(new URL(WORKSPACE_PDF_ROUTE, options.baseUrl).toString(), {
    method: "POST",
    headers: { Authorization: `Bearer ${options.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ workspaceId: options.workspaceId, path: options.path, html: options.html, paper: options.paper }),
  });
  if (!res.ok) {
    const message = (await res.text().catch(() => "")).trim();
    throw new Error(message || `The PDF could not be made (${res.status}).`);
  }
  return res.blob();
}

/** The PDF's name: the file's own, with its extension swapped for `.pdf`. */
export function pdfNameFor(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return `${dot > 0 ? fileName.slice(0, dot) : fileName}.pdf`;
}

/** Hand a blob to the browser as a download under `fileName`. */
export function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // The download has its own copy once started; a moment later the URL can go.
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
