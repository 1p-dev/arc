import { useCallback, useEffect, useMemo } from "react";
import { useLocation } from "react-router-dom";
import { ArrowUpRight, Download, Loader2 } from "lucide-react";

import { QuietScroller } from "@/components/QuietScroller";
import FileViewer from "@/components/workspace/FileViewer";
import { dirnameOf } from "@/components/workspace/resolveMarkdownLink";
import { useGateway } from "@/gateway/hooks";
import UrlPreviewPane from "@/components/right-panel/UrlPreviewPane";
import { useSidekickPreviewFile } from "@/components/sidekick/useSidekickPreviewFile";
import { usePresentation } from "@/contexts/PresentationContext";
import { readSidekickPanelState, sidekickFontStack } from "@/lib/sidekick-panel";
import { parseSidekickViewerQuery } from "@/lib/sidekick-viewer";

/**
 * One file, on its own (private-repo/1p/plans/sidekick/sections/24-side-panel.md, "Previews").
 *
 * The Sidekick side panel is 460 px wide, which is why it has no pane beside
 * the chat. The operator ruled that a preview there is its OWN window: the
 * panel opens `/sidekick/view?...` with `window.open`, and the companion, instead
 * of handing that one to the default browser, makes a native window holding a
 * web view of just this page. Resize, drag, maximise, full screen and close
 * then come from the operating system, which is the whole point -- none of them
 * are ours to draw.
 *
 * So this page is deliberately almost nothing: no app shell, no sidebar, no
 * chat, one quiet row with the file's name and the two ways out, and the site's
 * own `FileViewer` filling everything below it. `FileViewer` is what the
 * preview pane and the fullscreen workspace file modal both render, so an image
 * arrives in the existing zoom, pan and pinch lightbox, a PDF in the existing
 * same-origin iframe, and markdown, HTML, CSV, code, Word and Excel in the
 * renderers that already handle them.
 *
 * The item arrives as identifiers in the query, never as a signed URL: the
 * panel builds the URL synchronously from the click and this page signs for
 * itself once it has loaded, so nothing awaits between a click and a
 * `window.open`. `document.title` is set from the name on the query before any
 * of that, because the native title bar is the only chrome a viewer window has
 * and it should never read the product name while the file loads.
 *
 * A page (`kind=url`) is the other thing the chat previews: what `preview_url`
 * puts in the URL pane beside the chat on the site -- a hosted site, a form,
 * the noVNC view of a managed browser session. The window shows that same pane,
 * `UrlPreviewPane`, full-bleed under the quiet row, so Take control, Hand back
 * and the clipboard bridge work here exactly as they do in the pane; only the
 * pane's own close button is gone, because closing this window is the
 * operating system's.
 *
 * In a plain browser with no companion the same URL simply opens a tab and this
 * page renders identically, so the panel needs no second path.
 */
export default function SidekickView() {
  const location = useLocation();
  const presentation = usePresentation();
  const item = useMemo(() => parseSidekickViewerQuery(location.search), [location.search]);
  const page = item?.source.kind === "url" ? item.source : null;
  const file = useSidekickPreviewFile(page ? null : (item?.source ?? null));
  // A workspace file's own neighbours (an HTML page's CSS, JS and pictures, a Markdown file's pictures) load from its
  // folder through signed links, as in a file tab (private-repo/1p/plans/panels/ ruling 43).
  const gateway = useGateway();
  const workspaceSource = item?.source.kind === "workspace" ? item.source : null;
  const mdLinkResolver = useMemo(() => {
    if (!workspaceSource || !gateway?.httpBaseUrl) return undefined;
    const { workspaceId, path } = workspaceSource;
    return {
      baseDir: dirnameOf(path),
      onOpenPath: () => undefined,
      resolveAssetUrl: async (assetPath: string) => {
        const u = new URL("/__jobs__/workspace-file", gateway.httpBaseUrl);
        u.searchParams.set("workspaceId", workspaceId);
        u.searchParams.set("path", assetPath);
        return gateway.signedUrl(u.toString());
      },
    };
  }, [workspaceSource, gateway]);

  const title = item?.name || file.fileName || "Preview";
  useEffect(() => {
    document.title = title;
  }, [title]);

  // The window wears the same face the panel that opened it does: the host
  // operating system's by default, the site's Inter when the person toggled it
  // (SIDEBAR.md, "Fonts follow the operating system by default"). Read once --
  // the toggle lives in the panel, and a viewer window outlives nothing.
  const fontFamily = useMemo(
    () => sidekickFontStack(presentation.env?.os, readSidekickPanelState(presentation.surface).font),
    [presentation.env?.os, presentation.surface],
  );

  const download = useCallback(() => {
    if (!file.downloadUrl) return;
    // An anchor rather than a navigation: the gateway answers this URL with an
    // attachment disposition, so the web view's own download handling saves it
    // (WebView2's downloads, WKDownloadDelegate on the Mac) instead of the
    // viewer window navigating off its one allowed route.
    const link = document.createElement("a");
    link.href = file.downloadUrl;
    link.download = title;
    document.body.appendChild(link);
    link.click();
    link.remove();
  }, [file.downloadUrl, title]);

  return (
    <div
      data-presentation="viewer"
      className="flex flex-col overflow-hidden bg-background text-foreground"
      style={{ height: "100dvh", fontFamily }}
    >
      <div className="flex h-10 shrink-0 items-center gap-1 border-b border-border bg-background pl-3 pr-1.5">
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium leading-tight text-foreground">
          {title}
        </span>
        {file.downloadUrl && (
          <button
            type="button"
            onClick={download}
            title="Download"
            aria-label="Download"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <Download className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
        {(page?.url ?? file.browserUrl) && (
          <button
            type="button"
            onClick={() => window.open((page?.url ?? file.browserUrl)!, "_blank")}
            title="Open in browser"
            aria-label="Open in browser"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </div>

      <QuietScroller axis="both" frameClassName="flex-1" className="flex flex-col overflow-auto">
        {!item ? (
          <div className="flex flex-1 items-center justify-center px-6 text-center">
            <p className="text-sm text-muted-foreground">This window has no file to show.</p>
          </div>
        ) : page ? (
          <UrlPreviewPane url={page.url} />
        ) : file.loading ? (
          <div className="flex flex-1 items-center justify-center">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" aria-hidden="true" />
          </div>
        ) : file.error ? (
          <div className="flex flex-1 items-center justify-center px-6 text-center">
            <p className="text-sm text-destructive">{file.error}</p>
          </div>
        ) : (
          <FileViewer
            content={file.content}
            mimeType={file.mimeType}
            fileName={file.fileName}
            directUrl={file.directUrl}
            className="h-full"
            mdLinkResolver={mdLinkResolver}
          />
        )}
      </QuietScroller>
    </div>
  );
}
