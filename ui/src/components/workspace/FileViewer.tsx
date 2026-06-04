import { lazy, Suspense, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { FileX } from "lucide-react";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import CodeViewer from "@/components/workspace/CodeViewer";

// Heavy format viewers are lazy-loaded so their dependencies (wavesurfer.js,
// plyr, react-zoom-pan-pinch) only download when a matching file is actually
// opened, rather than riding along in the workspace route chunk. xlsx and
// mammoth are dynamically imported inside their viewers further down for the
// same reason.
const AudioPlayer = lazy(() => import("./viewers/AudioPlayer"));
const VideoPlayer = lazy(() => import("./viewers/VideoPlayer"));
const ImageViewer = lazy(() => import("./viewers/ImageViewer"));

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
  /** When true, text-based content gets readable width constraints (max-width 60%, centred). */
  wideMode?: boolean;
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

function isTextLikeMime(mime: string): boolean {
  return (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/javascript" ||
    mime === "application/typescript" ||
    mime === "application/xml" ||
    mime === "application/x-sh" ||
    mime === "application/x-httpd-php" ||
    mime === "application/sql" ||
    mime === "application/x-perl" ||
    mime === "application/toml" ||
    mime === "application/x-tex"
  );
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

// Shared spinner shown as the Suspense fallback while a lazy viewer chunk
// downloads. Mirrors the inline "Loading ..." spinners in the viewers below.
function ViewerSpinner({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground">
      <span className="animate-spin h-4 w-4 border-2 border-current border-t-transparent rounded-full inline-block" />
      {label}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Authenticated binary fetch helper
// ---------------------------------------------------------------------------
async function fetchBinaryBlob(
  directUrl: string,
  directUrlToken?: string,
): Promise<string> {
  const headers: HeadersInit = directUrlToken
    ? { Authorization: `Bearer ${directUrlToken}` }
    : {};
  const r = await fetch(directUrl, { headers });
  const blob = await r.blob();
  return URL.createObjectURL(blob);
}

// ---------------------------------------------------------------------------
// PDF viewer
// ---------------------------------------------------------------------------
function PdfViewer({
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
  const [src, setSrc] = useState("");
  const blobUrlRef = useRef<string | null>(null);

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
        if (!cancelled) setSrc(directUrl);
        return;
      }

      let url: string;
      if (directUrl) {
        url = await fetchBinaryBlob(directUrl, directUrlToken);
      } else if (content) {
        const b64 = content.startsWith("data:") ? content.split(",")[1] : content;
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const blob = new Blob([bytes], { type: mime });
        url = URL.createObjectURL(blob);
      } else {
        if (!cancelled) setSrc("");
        return;
      }
      if (!cancelled) {
        blobUrlRef.current = url;
        setSrc(url);
      } else {
        URL.revokeObjectURL(url);
      }
    };

    resolve().catch(() => { if (!cancelled) setSrc(""); });

    return () => {
      cancelled = true;
      revoke();
      setSrc("");
    };
  }, [directUrl, directUrlToken, content, mime]);

  if (!src) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <span className="animate-spin h-4 w-4 border-2 border-current border-t-transparent rounded-full inline-block" />
        Loading PDF...
      </div>
    );
  }

  return (
    <iframe
      src={src}
      title="PDF preview"
      className="w-full h-full min-h-[80vh] rounded-lg"
      style={{ border: "none" }}
    />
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
      const XLSX = await import("xlsx");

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
        return XLSX.utils.sheet_to_html(ws, { editable: false });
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
    return <div className="p-3 text-sm text-destructive">{error}</div>;
  }

  if (html === null) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <span className="animate-spin h-4 w-4 border-2 border-current border-t-transparent rounded-full inline-block" />
        Loading spreadsheet...
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full w-full overflow-hidden">
      {sheets.length > 1 && (
        <div className="flex gap-1 px-3 pt-2 pb-0 border-b border-border flex-shrink-0 overflow-x-auto">
          {sheets.map((name, i) => (
            <button
              key={name}
              type="button"
              onClick={() => { setActiveSheet(i); setHtml(htmlBySheet[i]); }}
              className={`px-3 py-1.5 text-xs rounded-t-md border-b-2 transition-colors cursor-pointer whitespace-nowrap ${
                i === activeSheet
                  ? "border-primary text-foreground font-medium"
                  : "border-transparent text-muted-foreground hover:text-foreground"
              }`}
            >
              {name}
            </button>
          ))}
        </div>
      )}
      <div className="flex-1 overflow-auto p-3">
        <div
          className="xlsx-table text-xs"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: SheetJS output, not user-controlled
          dangerouslySetInnerHTML={{ __html: html }}
        />
      </div>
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
      const mammoth = (await import("mammoth")).default;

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
      if (!cancelled) setHtml(result.value);
    };

    load().catch((err) => { if (!cancelled) setError(err?.message ?? "Failed to parse document."); });

    return () => { cancelled = true; };
  }, [directUrl, directUrlToken, content, mime]);

  if (error) {
    return <div className="p-3 text-sm text-destructive">{error}</div>;
  }

  if (html === null) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <span className="animate-spin h-4 w-4 border-2 border-current border-t-transparent rounded-full inline-block" />
        Loading document...
      </div>
    );
  }

  return (
    <div
      className="prose prose-base dark:prose-invert max-w-none"
      // biome-ignore lint/security/noDangerouslySetInnerHtml: mammoth output from user's own file
      dangerouslySetInnerHTML={{ __html: html }}
    />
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
}: {
  content: string;
  fileName?: string;
  className?: string;
}) {
  const [loaded, setLoaded] = useState(false);
  return (
    <div className={cn("relative h-[80vh] w-full bg-white", className)}>
      {!loaded && (
        <div className="absolute inset-0 flex items-center justify-center bg-white">
          <ViewerSpinner label="Rendering preview..." />
        </div>
      )}
      <iframe
        key={content}
        title={fileName || "html-preview"}
        srcDoc={content}
        sandbox="allow-scripts"
        onLoad={() => setLoaded(true)}
        className={cn(
          "h-[80vh] w-full bg-white transition-opacity duration-200",
          loaded ? "opacity-100" : "opacity-0",
          className,
        )}
      />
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
}: FileViewerProps) {
  const mime = normalizeMime(mimeType);
  // Treat HTML by extension too -- a momentarily-wrong server mime must never
  // fall through to the raw `<pre>` text branch for an .html/.htm file.
  const isHtml = mime === "text/html" || /\.(html?|htm)$/i.test(fileName ?? "");

  if (mime === "text/markdown") {
    if (editable) {
      return (
        <div className={cn("h-full overflow-auto p-3", className)}>
          <MarkdownEditor
            value={content}
            readOnly={false}
            onChange={(next) => onChange?.(next)}
            className="prose prose-base dark:prose-invert max-w-none min-h-[320px] focus:outline-none"
            placeholder="Start writing..."
          />
        </div>
      );
    }

    return (
      <div className={cn("h-full overflow-auto p-4", className)}>
        <div className={cn("prose prose-base dark:prose-invert", wideMode ? "max-w-[720px] mx-auto" : "max-w-none")}>
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>
        </div>
      </div>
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

    return <HtmlPreview content={content} fileName={fileName} className={className} />;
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

  if (mime === "application/pdf") {
    return (
      <div className={cn("flex w-full h-full", className)}>
        <PdfViewer directUrl={directUrl} directUrlToken={directUrlToken} content={content} mime={mime} />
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
      <div className={cn("w-full h-full", className)}>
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
      <div className={cn("overflow-auto", className)}>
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
      </div>
    );
  }

  if (isTextLikeMime(mime)) {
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
      <div className={cn("h-full overflow-auto", wideMode && "flex justify-center")}>
        <pre className={cn("whitespace-pre-wrap p-3 font-mono text-xs", className, wideMode && "max-w-[720px] w-full")}>
          {content}
        </pre>
      </div>
    );
  }

  if (editable && isTextLikeMime(mime)) {
    return (
      <Textarea
        value={content}
        onChange={(event) => onChange?.(event.target.value)}
        className={cn("h-full min-h-[320px] resize-none font-mono text-xs", className)}
      />
    );
  }

  return (
    <div className={cn("flex flex-col items-center justify-center gap-3 w-full h-full min-h-[320px]", className)}>
      <FileX className="h-16 w-16 text-muted-foreground/40" />
      <span className="text-sm text-muted-foreground">Binary file -- download to view.</span>
    </div>
  );
}
