import { Suspense, useEffect, useMemo, useRef, useState, type ComponentPropsWithoutRef } from "react";
import { QuietScroller } from "@/components/QuietScroller";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { FileX, ChevronRight, Download, ExternalLink, FileText } from "lucide-react";
import { PANEL_BAND_BUTTON, PanelBandControls, usePanelControlsSlot } from "@/components/panels/panel-controls-slot";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { formatBytes } from "@/lib/bytes";
import { isTextMime } from "@/lib/file-mime";
import { isModelMime } from "@/lib/model-formats";
import { canShowPdfInFrame, pdfDownloadName } from "@/lib/inline-pdf";
import { cn } from "@/lib/utils";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { anchorScroller, sourceRange } from "@/lib/reading-anchor/dom";
import { rehypeSourceRanges } from "@/lib/reading-anchor/rehype-source-ranges";
import { lfOffsets } from "@/lib/reading-anchor/source-text";
import { OUTSIDE_LINK_COMPONENTS } from "@/components/markdown/outside-links";
import CodeViewer from "@/components/workspace/CodeViewer";
import { FILE_PAGE_MARGIN } from "./file-page-margin";
import { rewriteHtmlAssets } from "./html-asset-urls";
import { pointInPageLinksAtFrame } from "./html-preview-anchors";
import {
  injectHtmlPreviewScrollbar,
  injectHtmlPreviewScrollbarAsync,
} from "./html-preview-scrollbar";
import { splitFrontmatter } from "@/lib/markdown-frontmatter";
import { fileMarkdownUrlTransform } from "@/lib/markdown-file-url";
import { useMarkdownImageUrl } from "@/lib/markdown-image-url";
import { classifyMarkdownLink } from "@/components/workspace/resolveMarkdownLink";
import { MissingFileOr } from "@/components/MissingFileNotice";
import { DelayedViewerLoader, ViewerLoading } from "./viewers/ViewerLoading";
import DownloadCard from "./viewers/DownloadCard";

// Heavy format viewers are lazy-loaded so their dependencies (wavesurfer.js,
// plyr, react-zoom-pan-pinch) only download when a matching file is actually
// opened, rather than riding along in the workspace route chunk. xlsx and
// mammoth are dynamically imported inside their viewers further down for the
// same reason.
const AudioPlayer = lazyWithRetry(() => import("./viewers/AudioPlayer"));
const VideoPlayer = lazyWithRetry(() => import("./viewers/VideoPlayer"));
const ImageViewer = lazyWithRetry(() => import("./viewers/ImageViewer"));
// three.js and Online 3D Viewer, about 1 MB, for 3D model and CAD files only.
const ModelViewer = lazyWithRetry(() => import("./viewers/model/ModelViewer"));
// The rich markdown editor (Plate on Slate, about 1.7 MB before minification)
// is only for editing a markdown file. The chat's markdown renderer imports this
// viewer for inline file previews, so a static import here put the editor on
// every chat page's first load (#845).
const MarkdownEditor = lazyWithRetry(() =>
  import("@/components/MarkdownEditor").then((module) => ({ default: module.MarkdownEditor })),
);

interface FileViewerProps {
  content: string;
  mimeType: string;
  fileName?: string;
  editable?: boolean;
  onChange?: (next: string) => void;
  className?: string;
  /** Direct HTTP URL for media/document streaming. When provided, used instead of base64. */
  directUrl?: string;
  /** Bearer token to attach as Authorization header when fetching directUrl. */
  directUrlToken?: string;
  /** Whether to show the background VU visualiser for audio files. */
  visualiserEnabled?: boolean;
  /** The file has a tab or the whole window to itself: Markdown takes its width, less the page margin. */
  wideMode?: boolean;
  /**
   * Enables relative-link resolution when rendering a markdown file that lives
   * in a workspace. Without it the markdown renderer leaves relative `./x.md`
   * links and `![](./img.png)` images untouched -- which 404 against the SPA
   * route the preview is shown at. See resolveMarkdownLink.ts.
   */
  mdLinkResolver?: MarkdownLinkResolver;
  /** Remount the HTML preview after a workspace refresh, even if its text is unchanged. */
  htmlPreviewRevision?: number;
}

/**
 * Hooks the markdown renderer up to the surrounding workspace so relative links
 * resolve against the previewed file's own directory rather than the SPA URL.
 * Supplied by preview contexts that know the file's workspace location
 * (FilePreviewPane); omitted everywhere else (artifacts, ad-hoc content).
 */
export interface MarkdownLinkResolver {
  /** Directory of the rendered file, workspace-relative (no leading slash). */
  baseDir: string;
  /** Open a resolved workspace-relative path in the preview. */
  onOpenPath: (path: string) => void;
  /** Resolve a workspace-relative asset path to a streamable URL (images). */
  resolveAssetUrl: (path: string) => Promise<string>;
}

function FileMarkdownImage({
  src: source,
  node: _node,
  assets,
  ...props
}: ComponentPropsWithoutRef<"img"> & { node?: unknown; assets?: MarkdownLinkResolver }) {
  const { src, loading, failed } = useMarkdownImageUrl(source, { assets });
  const [failedSrc, setFailedSrc] = useState<string>();
  if (failed || (src && failedSrc === src)) {
    return (
      <span className="not-prose my-2 inline-flex items-center gap-2 rounded-md border border-border bg-muted/50 px-3 py-1.5 text-sm text-muted-foreground">
        <FileX className="h-4 w-4 shrink-0" />
        <span>Image failed to load.</span>
      </span>
    );
  }
  if (loading) {
    return (
      <span className="not-prose my-2 inline-flex items-center">
        <DelayedViewerLoader size="1rem" label="Loading image" />
      </span>
    );
  }
  return <img {...props} src={src} onError={() => setFailedSrc(src)} />;
}

const MD_LINK_CLASS = "text-[hsl(var(--brand-icon))] underline underline-offset-2 hover:opacity-80";

/** Build the `a`/`img` overrides that reinterpret relative hrefs against the
 *  previewed file's workspace directory. Relative links to other workspace
 *  files re-open the preview in place; workspace images stream via signed URLs;
 *  external links, anchors, and absolute URLs behave normally. */
function makeWorkspaceMarkdownComponents(resolver?: MarkdownLinkResolver): Components {
  const img: Components["img"] = (props) => <FileMarkdownImage {...props} assets={resolver} />;
  if (!resolver) return { ...OUTSIDE_LINK_COMPONENTS, img };

  const { baseDir, onOpenPath } = resolver;
  return {
    a: ({ href, children, node: _node, ...props }: ComponentPropsWithoutRef<"a"> & { node?: unknown }) => {
      const link = typeof href === "string" ? classifyMarkdownLink(baseDir, href) : null;
      if (link?.kind === "workspace") {
        return (
          <a
            {...props}
            href={href}
            onClick={(e) => { e.preventDefault(); onOpenPath(link.path); }}
            className={cn(MD_LINK_CLASS, "cursor-pointer")}
          >
            {children}
          </a>
        );
      }
      if (!href) {
        return <span>{children}</span>;
      }
      if (link?.kind === "anchor") {
        return <a {...props} href={href} className={MD_LINK_CLASS}>{children}</a>;
      }
      return (
        <a {...props} href={href} target="_blank" rel="noreferrer" className={MD_LINK_CLASS}>
          {children}
        </a>
      );
    },
    img,
  };
}

function normalizeMime(mimeType: string): string {
  return (mimeType || "").split(";")[0].trim().toLowerCase();
}

function parseCsvRows(input: string, maxRows = 200): string[][] {
  const rows = input.split(/\r?\n/).slice(0, maxRows);
  return rows
    .filter((row) => row.length > 0)
    .map((row) => row.split(",").map((cell) => cell.trim()));
}

// Code-like mimes get the syntax-highlighted CodeViewer. Markdown, plain text,
// HTML, CSV, and JSON keep their dedicated viewers above this check.
function isCodeMime(mime: string): boolean {
  return (
    mime === "application/javascript" ||
    mime === "text/javascript" ||
    mime === "application/typescript" ||
    mime === "text/x-typescript" ||
    mime === "text/x-python" ||
    mime === "text/x-shellscript" ||
    mime === "application/x-sh" ||
    mime === "application/xml" ||
    mime === "text/xml" ||
    mime === "text/css" ||
    mime === "text/x-yaml" ||
    mime === "application/yaml" ||
    mime === "application/x-yaml" ||
    mime === "text/x-toml" ||
    mime === "application/toml" ||
    mime === "application/x-httpd-php" ||
    mime === "application/sql" ||
    mime === "text/x-rustsrc" ||
    mime === "text/x-go" ||
    mime === "text/x-ruby" ||
    mime === "text/x-csharp" ||
    mime === "text/x-kotlin" ||
    mime === "text/x-swift" ||
    mime === "text/x-vue" ||
    mime === "text/x-svelte"
  );
}

// The Suspense fallback while a lazy viewer chunk downloads: the same centred
// brand loader as the viewers' own loading states.
function ViewerSpinner({ label }: { label: string }) {
  return <ViewerLoading label={label} />;
}

// ---------------------------------------------------------------------------
// PDF viewer
// ---------------------------------------------------------------------------

/**
 * A PDF held as a blob is always typed as one, whatever the response said, so
 * the frame shows it with the browser's PDF viewer (the CSP's
 * `frame-src 'self' blob:` lets it in).
 */
async function fetchPdfBlob(directUrl: string, directUrlToken?: string): Promise<Blob> {
  const headers: HeadersInit = directUrlToken ? { Authorization: `Bearer ${directUrlToken}` } : {};
  const r = await fetch(directUrl, { headers });
  return new Blob([await r.arrayBuffer()], { type: "application/pdf" });
}

function pdfBlobFromBase64(content: string): Blob {
  const b64 = content.startsWith("data:") ? content.split(",")[1] : content;
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return new Blob([bytes], { type: "application/pdf" });
}

type ResolvedPdf = {
  /** What the frame and the Download link point at: the URL itself, or a blob of the bytes. */
  src: string;
  /** True when `src` is a blob: URL made here, which a new tab on a phone cannot open. */
  isBlob: boolean;
  /** Known only when the bytes are here. */
  size?: number;
};

const PDF_ACTION_CLASS = "h-8 gap-1.5 px-3 text-xs";

/** Open (a new tab: the platform's own PDF viewer) and Download, on every device. */
function PdfActions({ pdf, fileName, canOpen }: { pdf: ResolvedPdf; fileName?: string; canOpen: boolean }) {
  return (
    <div className="flex items-center gap-2">
      {canOpen ? (
        <Button asChild variant="outline" size="sm" className={PDF_ACTION_CLASS}>
          <a href={pdf.src} target="_blank" rel="noopener noreferrer">
            <ExternalLink />
            Open
          </a>
        </Button>
      ) : null}
      <Button asChild variant="outline" size="sm" className={PDF_ACTION_CLASS}>
        <a href={pdf.src} download={pdfDownloadName(fileName)}>
          <Download />
          Download
        </a>
      </Button>
    </div>
  );
}

function PdfViewer({
  directUrl,
  directUrlToken,
  content,
  fileName,
}: {
  directUrl?: string;
  directUrlToken?: string;
  content: string;
  fileName?: string;
}) {
  const [pdf, setPdf] = useState<ResolvedPdf | null>(null);
  const blobUrlRef = useRef<string | null>(null);
  const bandSlot = usePanelControlsSlot();
  // Phones cannot show a PDF in a frame (#872); they get a card instead.
  const inFrame = useMemo(() => canShowPdfInFrame(), []);

  useEffect(() => {
    let cancelled = false;
    const revoke = () => {
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };

    const resolve = async () => {
      revoke();

      if (directUrl && !directUrlToken) {
        if (!cancelled) setPdf({ src: directUrl, isBlob: false });
        return;
      }

      let blob: Blob;
      if (directUrl) {
        blob = await fetchPdfBlob(directUrl, directUrlToken);
      } else if (content) {
        blob = pdfBlobFromBase64(content);
      } else {
        if (!cancelled) setPdf(null);
        return;
      }
      const url = URL.createObjectURL(blob);
      if (!cancelled) {
        blobUrlRef.current = url;
        setPdf({ src: url, isBlob: true, size: blob.size });
      } else {
        URL.revokeObjectURL(url);
      }
    };

    resolve().catch(() => { if (!cancelled) setPdf(null); });

    return () => {
      cancelled = true;
      revoke();
      setPdf(null);
    };
  }, [directUrl, directUrlToken, content]);

  if (!pdf) {
    return (
      <ViewerLoading label="Loading PDF" />
    );
  }

  // A blob: URL does not survive a new tab on a phone, so there it is Download
  // only; a signed or direct URL opens anywhere.
  const canOpen = inFrame || !pdf.isBlob;
  const name = fileName?.split("/").pop() || "PDF document";

  if (!inFrame) {
    return (
      <div className="flex w-full items-center justify-center p-6">
        <div className="flex w-full max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-card p-6 text-center">
          <FileText className="h-10 w-10 text-muted-foreground/60" aria-hidden="true" />
          <div className="min-w-0 max-w-full">
            <p className="truncate text-sm font-medium text-foreground" title={name}>{name}</p>
            <p className="text-xs text-muted-foreground">
              {pdf.size !== undefined ? `PDF · ${formatBytes(pdf.size)}` : "PDF"}
            </p>
          </div>
          <PdfActions pdf={pdf} fileName={fileName} canOpen={canOpen} />
        </div>
      </div>
    );
  }

  // In a tab the band already carries the file's download; only Open joins it there, as an icon (private-repo/1p/plans/panels/ B5).
  if (bandSlot !== undefined) {
    return (
      <div className="flex h-full w-full min-w-0 flex-col">
        <PanelBandControls slot={bandSlot}>
          <a
            href={pdf.src}
            target="_blank"
            rel="noopener noreferrer"
            className={PANEL_BAND_BUTTON}
            title="Open in a new tab"
            aria-label={`Open ${name} in a new tab`}
          >
            <ExternalLink className="h-4 w-4" aria-hidden="true" />
          </a>
        </PanelBandControls>
        <iframe src={pdf.src} title="PDF preview" className="w-full flex-1 min-h-0" style={{ border: "none" }} />
      </div>
    );
  }

  return (
    <div className="flex h-full w-full min-w-0 flex-col gap-2">
      <div className="flex justify-end px-2 pt-2">
        <PdfActions pdf={pdf} fileName={fileName} canOpen={canOpen} />
      </div>
      <iframe
        src={pdf.src}
        title="PDF preview"
        className="w-full flex-1 min-h-[80vh] rounded-lg"
        style={{ border: "none" }}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// XLSX / spreadsheet viewer
// ---------------------------------------------------------------------------
function XlsxViewer({
  directUrl,
  directUrlToken,
  content,
  mime,
}: {
  directUrl?: string;
  directUrlToken?: string;
  content: string;
  mime: string;
}) {
  const [html, setHtml] = useState<string | null>(null);
  const [sheets, setSheets] = useState<string[]>([]);
  const [activeSheet, setActiveSheet] = useState(0);
  const [htmlBySheet, setHtmlBySheet] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      // Dynamic import: SheetJS (~700 kB) is the single biggest dependency in
      // the app, so it only loads the first time a spreadsheet is opened.
      const [XLSX, { sanitizePreviewHtml }] = await Promise.all([
        import("xlsx"),
        import("@/lib/sanitize-preview-html"),
      ]);

      let arrayBuffer: ArrayBuffer;
      if (directUrl) {
        const headers: HeadersInit = directUrlToken
          ? { Authorization: `Bearer ${directUrlToken}` }
          : {};
        const r = await fetch(directUrl, { headers });
        arrayBuffer = await r.arrayBuffer();
      } else {
        const b64 = content.startsWith("data:") ? content.split(",")[1] : content;
        const binary = atob(b64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        arrayBuffer = bytes.buffer;
      }

      const workbook = XLSX.read(arrayBuffer, { type: "array" });
      const sheetNames = workbook.SheetNames;
      const htmls = sheetNames.map((name) => {
        const ws = workbook.Sheets[name];
        return sanitizePreviewHtml(XLSX.utils.sheet_to_html(ws, { editable: false }));
      });

      if (!cancelled) {
        setSheets(sheetNames);
        setHtmlBySheet(htmls);
        setHtml(htmls[0] ?? "");
        setActiveSheet(0);
      }
    };

    load().catch((err) => { if (!cancelled) setError(err?.message ?? "Failed to parse spreadsheet."); });

    return () => { cancelled = true; };
  }, [directUrl, directUrlToken, content, mime]);

  if (error) {
    return (
      <MissingFileOr error={error} noun="file">
        <div className="p-3 text-sm text-destructive">{error}</div>
      </MissingFileOr>
    );
  }

  if (html === null) {
    return (
      <ViewerLoading label="Loading spreadsheet" />
    );
  }

  return (
    <div className="flex flex-col h-full w-full overflow-hidden">
      {sheets.length > 1 && (
        <QuietScroller axis="x" frameClassName="border-b border-border flex-shrink-0" className="flex gap-1 px-3 pt-2 pb-0 overflow-x-auto">
          {sheets.map((name, i) => (
            <button
              key={name}
              type="button"
              onClick={() => { setActiveSheet(i); setHtml(htmlBySheet[i]); }}
              // One weight for every sheet tab, so selecting one never moves the others.
              className={`px-3 py-1.5 text-xs font-medium rounded-t-md border-b-2 transition-colors cursor-pointer whitespace-nowrap ${
                i === activeSheet
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground"
              }`}
            >
              {name}
            </button>
          ))}
        </QuietScroller>
      )}
      <QuietScroller axis="both" frameClassName="flex-1" className="overflow-auto p-3">
        <div
          className="xlsx-table text-xs"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitised with DOMPurify allowlist (sanitizePreviewHtml)
          dangerouslySetInnerHTML={{ __html: html }}
        />
      </QuietScroller>
    </div>
  );
}

// ---------------------------------------------------------------------------
// DOCX viewer
// ---------------------------------------------------------------------------
function DocxViewer({
  directUrl,
  directUrlToken,
  content,
  mime,
}: {
  directUrl?: string;
  directUrlToken?: string;
  content: string;
  mime: string;
}) {
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      // Dynamic import: mammoth + its docx-parsing transitive deps (parse5,
      // jszip, xmldom, bluebird, ...) only load when a Word doc is opened.
      const [mammothModule, { sanitizePreviewHtml }] = await Promise.all([
        import("mammoth"),
        import("@/lib/sanitize-preview-html"),
      ]);
      const mammoth = mammothModule.default;

      let arrayBuffer: ArrayBuffer;
      if (directUrl) {
        const headers: HeadersInit = directUrlToken
          ? { Authorization: `Bearer ${directUrlToken}` }
          : {};
        const r = await fetch(directUrl, { headers });
        arrayBuffer = await r.arrayBuffer();
      } else {
        const b64 = content.startsWith("data:") ? content.split(",")[1] : content;
        const binary = atob(b64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        arrayBuffer = bytes.buffer;
      }

      const result = await mammoth.convertToHtml({ arrayBuffer });
      if (!cancelled) setHtml(sanitizePreviewHtml(result.value));
    };

    load().catch((err) => { if (!cancelled) setError(err?.message ?? "Failed to parse document."); });

    return () => { cancelled = true; };
  }, [directUrl, directUrlToken, content, mime]);

  if (error) {
    return (
      <MissingFileOr error={error} noun="file">
        <div className="p-3 text-sm text-destructive">{error}</div>
      </MissingFileOr>
    );
  }

  if (html === null) {
    return (
      <ViewerLoading label="Loading document" />
    );
  }

  return (
    <QuietScroller axis="both" frameClassName="flex-auto" className="overflow-auto p-4">
      <div
        className="prose prose-base dark:prose-invert max-w-none"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitised with DOMPurify allowlist (sanitizePreviewHtml)
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </QuietScroller>
  );
}

/**
 * HTML preview iframe that fades in only once its document has actually
 * rendered. The srcDoc parse + the page's own first paint can briefly flash
 * raw/unstyled markup (especially on the auto-restore-on-load path); holding the
 * iframe at opacity 0 behind a spinner until `onLoad` hides that "renders as
 * raw" flicker. Keyed on content so a refresh/live-reload remounts cleanly and
 * re-runs the fade rather than swapping srcDoc in place.
 */
function HtmlPreview({
  content,
  fileName,
  className,
  resolver,
}: {
  content: string;
  fileName?: string;
  className?: string;
  /** The file's workspace folder: its own stylesheets, scripts and pictures load from there (html-asset-urls.ts). */
  resolver?: MarkdownLinkResolver;
}) {
  const [loaded, setLoaded] = useState(false);
  // The page as drawn: the file's text with its relative references pointed at the workspace. Null while that is
  // worked out, so the page never paints once bare and again styled.
  // In-page links (`#footer`) are pointed at the frame itself (html-preview-anchors.ts), and the chat's fading
  // overlay scrollbar is added last so asset rewriting never treats its script as a workspace file. The thumb's
  // contrast is chosen from the page's own background inside the frame, so switching Arc's theme leaves the preview
  // mounted and keeps the reader's scroll position and typed inputs intact.
  // Without a resolver, Arc has signed no workspace URLs for this page, so never fetch any address the HTML names.
  const emptySignedUrls = useMemo<ReadonlySet<string>>(() => new Set(), []);
  const [page, setPage] = useState<string | null>(
    resolver ? null : () => injectHtmlPreviewScrollbar(pointInPageLinksAtFrame(content), { allowedUrls: emptySignedUrls }),
  );
  const baseDir = resolver?.baseDir;
  const resolveAssetUrl = resolver?.resolveAssetUrl;
  useEffect(() => {
    if (baseDir === undefined || !resolveAssetUrl) {
      setPage(injectHtmlPreviewScrollbar(pointInPageLinksAtFrame(content), { allowedUrls: emptySignedUrls }));
      return;
    }
    let cancelled = false;
    setPage(null);
    const signedUrls = new Set<string>();
    const trackedResolveAssetUrl = async (assetPath: string) => {
      const signed = await resolveAssetUrl(assetPath);
      if (signed) {
        signedUrls.add(signed);
      }
      return signed;
    };
    rewriteHtmlAssets(content, baseDir, trackedResolveAssetUrl)
      .catch(() => content)
      .then((rewritten) => injectHtmlPreviewScrollbarAsync(pointInPageLinksAtFrame(rewritten), { allowedUrls: signedUrls }))
      .catch(() => pointInPageLinksAtFrame(content))
      .then((nextPage) => {
        if (!cancelled) {
          setPage(nextPage);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [content, baseDir, resolveAssetUrl, emptySignedUrls]);
  return (
    <div className={cn("relative h-[80vh] w-full bg-white", className)}>
      {!loaded && (
        <div className="absolute inset-0 flex items-center justify-center bg-white">
          <ViewerSpinner label="Rendering preview..." />
        </div>
      )}
      {page === null ? null : (
      <iframe
        key={page}
        title={fileName || "html-preview"}
        srcDoc={page}
        sandbox="allow-scripts"
        onLoad={() => setLoaded(true)}
        className={cn(
          "h-[80vh] w-full bg-white transition-opacity duration-200",
          loaded ? "opacity-100" : "opacity-0",
          className,
        )}
      />
      )}
    </div>
  );
}

/** Priority order for the one value we surface inline when the block is closed. */
const FRONTMATTER_HEADLINE_KEYS = ["name", "title", "id", "slug"];

/**
 * Renders a markdown file's YAML frontmatter as a tidy, collapsible metadata
 * panel instead of letting the raw `---` render as a stray horizontal rule with
 * loose key/value text below it. Strict monospace, muted keys, source order and
 * indentation preserved (we colour each raw line rather than re-parsing YAML, so
 * nested blocks and lists survive intact). Collapsed by default with the file's
 * name/title shown inline so it stays out of the way until wanted.
 */
function FrontmatterBlock({ raw, range }: { raw: string; range: { start: number; end: number } }) {
  const [open, setOpen] = useState(false);
  const lines = useMemo(() => raw.replace(/\s+$/, "").split(/\r?\n/), [raw]);
  const { headline, fieldCount } = useMemo(() => {
    let head: string | null = null;
    let count = 0;
    const found: Record<string, string> = {};
    for (const line of lines) {
      const m = /^([A-Za-z0-9_.-]+):\s?(.*)$/.exec(line);
      if (!m) continue;
      count += 1;
      if (!(m[1] in found)) found[m[1]] = m[2].trim();
    }
    for (const key of FRONTMATTER_HEADLINE_KEYS) {
      if (found[key]) { head = found[key]; break; }
    }
    return { headline: head, fieldCount: count };
  }, [lines]);

  return (
    <div className="not-prose mb-5 overflow-hidden rounded-md border border-border/60 bg-muted/40 font-mono text-xs" {...sourceRange(range.start, range.end)}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-muted/70"
        aria-expanded={open}
      >
        <ChevronRight className={cn("h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150", open && "rotate-90")} />
        <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Metadata</span>
        {!open && headline && (
          <span className="truncate text-muted-foreground/80">{headline}</span>
        )}
        <span className="ml-auto shrink-0 text-[10px] tabular-nums text-muted-foreground/60">
          {fieldCount} {fieldCount === 1 ? "field" : "fields"}
        </span>
      </button>
      {open && (
        <div className="border-t border-border/60 px-3 py-2.5 leading-relaxed">
          {lines.map((line, i) => (
            <FrontmatterLine key={i} line={line} />
          ))}
        </div>
      )}
    </div>
  );
}

/** One raw YAML line, colourised: `key:` muted, value in the foreground; list
 *  items and nested/continuation lines kept verbatim with their indentation. */
function FrontmatterLine({ line }: { line: string }) {
  if (line.trim() === "") return <div className="h-2" aria-hidden />;
  const m = /^(\s*)([A-Za-z0-9_.-]+)(:)(\s?)(.*)$/.exec(line);
  if (!m) {
    return <div className="whitespace-pre-wrap break-words text-foreground/70">{line}</div>;
  }
  const [, indent, key, colon, space, value] = m;
  return (
    <div className="whitespace-pre-wrap break-words">
      <span className="text-muted-foreground">{indent}{key}{colon}{space}</span>
      <span className="text-foreground/90">{value}</span>
    </div>
  );
}

export default function FileViewer({
  content,
  mimeType,
  fileName,
  editable = false,
  onChange,
  className,
  directUrl,
  directUrlToken,
  visualiserEnabled = true,
  wideMode = false,
  mdLinkResolver,
  htmlPreviewRevision,
}: FileViewerProps) {
  const mime = normalizeMime(mimeType);
  // Treat HTML by extension too -- a momentarily-wrong server mime must never
  // fall through to the raw `<pre>` text branch for an .html/.htm file.
  const isHtml = mime === "text/html" || /\.(html?|htm)$/i.test(fileName ?? "");

  // Keep the image component stable so re-renders do not restart resolution.
  const mdComponents = useMemo(
    () => makeWorkspaceMarkdownComponents(mdLinkResolver),
    [mdLinkResolver],
  );

  if (mime === "text/markdown") {
    if (editable) {
      return (
        <QuietScroller frameClassName={cn("h-full", className)} className="overflow-auto p-3">
          <Suspense fallback={<ViewerSpinner label="Loading editor..." />}>
            <MarkdownEditor
              value={content}
              readOnly={false}
              onChange={(next) => onChange?.(next)}
              className="prose prose-base dark:prose-invert max-w-none min-h-[320px] focus:outline-none"
              placeholder="Start writing..."
            />
          </Suspense>
        </QuietScroller>
      );
    }

    const { frontmatter, body } = splitFrontmatter(content);
    // Each block says where its text is in the file, so a file tab keeps the reader's place when it swaps this view
    // for an editor and back (components/right-panel/reading-place.ts).
    const bodyStart = content.length - body.length;
    return (
      <QuietScroller axis="both" frameClassName={cn("h-full", className)} className={cn("overflow-auto p-4", wideMode && FILE_PAGE_MARGIN)} {...anchorScroller}>
        {/* A box stands in place of the bullet, as in the editor (markdown/list-item.tsx). */}
        <div className="prose prose-base dark:prose-invert max-w-none [&_.task-list-item]:list-none">
          {frontmatter != null && <FrontmatterBlock raw={frontmatter} range={{ start: 0, end: lfOffsets(content)(bodyStart) }} />}
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            rehypePlugins={[rehypeSourceRanges(content, bodyStart)]}
            components={mdComponents}
            urlTransform={fileMarkdownUrlTransform}
          >
            {body}
          </ReactMarkdown>
        </div>
      </QuietScroller>
    );
  }

  if (isHtml) {
    if (editable) {
      return (
        <Textarea
          value={content}
          onChange={(event) => onChange?.(event.target.value)}
          className={cn("h-full min-h-[320px] resize-none font-mono text-xs", className)}
        />
      );
    }

    return <HtmlPreview key={htmlPreviewRevision} content={content} fileName={fileName} className={className} resolver={mdLinkResolver} />;
  }

  if (mime.startsWith("image/")) {
    return (
      <Suspense fallback={<ViewerSpinner label="Loading image..." />}>
        <ImageViewer
          content={content}
          mime={mime}
          directUrl={directUrl}
          fileName={fileName}
          className={className}
        />
      </Suspense>
    );
  }

  if (mime.startsWith("video/")) {
    return (
      <Suspense fallback={<ViewerSpinner label="Loading video..." />}>
        <VideoPlayer mime={mime} directUrl={directUrl} content={content} />
      </Suspense>
    );
  }

  if (mime.startsWith("audio/")) {
    const src = content.startsWith("data:") ? content : `data:${mime};base64,${content}`;
    return (
      <Suspense fallback={<ViewerSpinner label="Loading audio..." />}>
        <AudioPlayer src={src} fileName={fileName} directUrl={directUrl} visualiserEnabled={visualiserEnabled} />
      </Suspense>
    );
  }

  if (isModelMime(mime)) {
    return (
      <Suspense fallback={<ViewerSpinner label="Loading model..." />}>
        <ModelViewer
          directUrl={directUrl}
          directUrlToken={directUrlToken} // secret-scan-ok: passes the prop through, holds no secret
          content={content}
          fileName={fileName ?? "model"}
          className={className}
        />
      </Suspense>
    );
  }

  if (mime === "application/pdf") {
    return (
      <div className={cn("flex w-full h-full", className)}>
        <PdfViewer
          directUrl={directUrl}
          directUrlToken={directUrlToken} // secret-scan-ok: passes the prop through, holds no secret
          content={content}
          fileName={fileName}
        />
      </div>
    );
  }

  if (
    mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
    mime === "application/vnd.ms-excel"
  ) {
    return (
      <div className={cn("flex flex-col w-full h-full", className)}>
        <XlsxViewer directUrl={directUrl} directUrlToken={directUrlToken} content={content} mime={mime} />
      </div>
    );
  }

  if (
    mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    mime === "application/msword"
  ) {
    return (
      <div className={cn("flex flex-col w-full h-full", className)}>
        <DocxViewer directUrl={directUrl} directUrlToken={directUrlToken} content={content} mime={mime} />
      </div>
    );
  }

  if (mime === "application/json") {
    if (editable) {
      return (
        <Textarea
          value={content}
          onChange={(event) => onChange?.(event.target.value)}
          className={cn("h-full min-h-[320px] resize-none font-mono text-xs", className)}
        />
      );
    }

    return <CodeViewer content={content} mimeType={mime} fileName={fileName} className={className} />;
  }

  if (isCodeMime(mime)) {
    if (editable) {
      return (
        <Textarea
          value={content}
          onChange={(event) => onChange?.(event.target.value)}
          className={cn("h-full min-h-[320px] resize-none font-mono text-xs", className)}
        />
      );
    }

    return <CodeViewer content={content} mimeType={mime} fileName={fileName} className={className} />;
  }

  if (mime === "text/csv") {
    if (editable) {
      return (
        <Textarea
          value={content}
          onChange={(event) => onChange?.(event.target.value)}
          className={cn("h-full min-h-[320px] resize-none font-mono text-xs", className)}
        />
      );
    }

    const rows = parseCsvRows(content);
    if (rows.length === 0) {
      return <div className={cn("p-3 text-sm text-muted-foreground", className)}>No rows.</div>;
    }

    return (
      <QuietScroller axis="both" frameClassName={className} className="overflow-auto">
        <table className="w-full border-collapse text-xs">
          <tbody>
            {rows.map((row, rowIndex) => (
              <tr key={`row-${rowIndex}`} className="border-b border-border">
                {row.map((cell, cellIndex) => (
                  <td key={`cell-${rowIndex}-${cellIndex}`} className="px-2 py-1 align-top">
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </QuietScroller>
    );
  }

  if (isTextMime(mime)) {
    if (editable) {
      return (
        <Textarea
          value={content}
          onChange={(event) => onChange?.(event.target.value)}
          className={cn("h-full min-h-[320px] resize-none font-mono text-xs", className)}
        />
      );
    }

    return (
      <QuietScroller frameClassName="h-full" className="overflow-auto" {...anchorScroller}>
        <pre data-source-text="" className={cn("whitespace-pre-wrap p-3 font-mono text-xs", className)}>
          {content}
        </pre>
      </QuietScroller>
    );
  }

  return (
    <DownloadCard
      content={content}
      fileName={fileName}
      directUrl={directUrl}
      directUrlToken={directUrlToken} // secret-scan-ok: passes the prop through, holds no secret
      className={className}
    />
  );
}
