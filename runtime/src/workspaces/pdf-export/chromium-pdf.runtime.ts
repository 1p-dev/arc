/**
 * A print document (the page the UI builds for Print: rendered Markdown, an
 * HTML file, a text or code file, a picture) to PDF with headless Chromium,
 * for a workspace file's "Download as PDF".
 *
 * Nothing reaches the network. The document is served from memory at an
 * address that resolves nowhere; every request it makes is intercepted, and
 * only the document's own signed workspace assets are answered, by the caller,
 * from disk; everything else is refused. Behind that, host resolution maps
 * every name to nothing and the proxy is a closed local port, so a request the
 * interception missed still has nowhere to go. Scripts are off, so the page
 * cannot open a socket, and the profile is a directory in the run's own work
 * directory, removed with it. Chromium gets a bare environment, never the
 * gateway's.
 *
 * Loaded lazily by the route (it pulls in playwright-core).
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type BrowserContext } from "playwright-core";
import { resolveSystemChromium } from "../../infra/system-chromium.js";
import type { HtmlPdfInput } from "./html-pdf-types.js";

/** Where the document is served from: `.invalid` never resolves (RFC 2606). */
export const PRINT_DOCUMENT_URL = "https://print.invalid/document.html";

const ISOLATION_ARGS = [
  "--disable-dev-shm-usage",
  "--host-resolver-rules=MAP * ~NOTFOUND",
  "--proxy-server=http://127.0.0.1:9",
  "--proxy-bypass-list=<-loopback>",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-domain-reliability",
  "--no-pings",
];

/** The Chromium this host would render with, or undefined when it has none. */
export function resolvePdfChromium(): string | undefined {
  let registryPath: string | undefined;
  try {
    registryPath = chromium.executablePath();
  } catch {
    registryPath = undefined;
  }
  return resolveSystemChromium(registryPath);
}

function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

async function openContext(input: HtmlPdfInput): Promise<BrowserContext> {
  return chromium.launchPersistentContext(join(input.workDir, "chromium-profile"), {
    executablePath: input.executablePath,
    headless: true,
    args: ISOLATION_ARGS,
    // TMPDIR stays the gateway's own: Chromium puts its singleton socket there, and a socket path past 107
    // characters (a work directory deep in a temp tree) aborts the launch.
    env: { PATH: "/usr/bin:/bin", HOME: input.workDir, TMPDIR: tmpdir(), LANG: "C.UTF-8" },
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    javaScriptEnabled: false,
    serviceWorkers: "block",
    acceptDownloads: false,
  });
}

/**
 * The PDF's bytes. When `signal` aborts, the browser is closed and this
 * rejects only once it has: the caller removes the work directory after.
 */
export async function renderHtmlToPdf(input: HtmlPdfInput): Promise<Buffer> {
  input.signal.throwIfAborted();
  const opening = openContext(input);
  const closeOnAbort = () => {
    void opening.then((context) => context.close()).catch(() => {});
  };
  input.signal.addEventListener("abort", closeOnAbort, { once: true });
  let context: BrowserContext | undefined;
  try {
    context = await opening;
    input.signal.throwIfAborted();
    const page = context.pages()[0] ?? (await context.newPage());
    let assets = 0;
    let assetBytes = 0;
    await page.route("**/*", async (route) => {
      const raw = route.request().url();
      if (raw === PRINT_DOCUMENT_URL) {
        await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: input.html });
        return;
      }
      const url = parseUrl(raw);
      const asset = url && assets < input.maxAssets ? await input.resolveAsset(url).catch(() => null) : null;
      if (!asset || assetBytes + asset.body.length > input.maxAssetBytesTotal) {
        await route.abort("blockedbyclient");
        return;
      }
      assets += 1;
      assetBytes += asset.body.length;
      await route.fulfill({ status: 200, contentType: asset.contentType, body: asset.body });
    });
    await page.goto(PRINT_DOCUMENT_URL, { waitUntil: "load" });
    return await page.pdf({
      format: input.paper === "letter" ? "Letter" : "A4",
      printBackground: true,
      preferCSSPageSize: true,
      margin: { top: "16mm", bottom: "16mm", left: "14mm", right: "14mm" },
    });
  } finally {
    input.signal.removeEventListener("abort", closeOnAbort);
    await (context ?? (await opening.catch(() => undefined)))?.close().catch(() => {});
  }
}
