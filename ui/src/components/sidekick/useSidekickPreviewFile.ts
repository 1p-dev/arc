import { useEffect, useMemo, useState } from "react";

import { useGateway } from "@/gateway/hooks";
import { useJobsApi } from "@/gateway/jobsApi";
import { base64ToBytes, decodeTextLossy, isTextMime } from "@/lib/file-mime";
import {
  sidekickPreviewFileName,
  sidekickPreviewKind,
  sidekickPreviewMime,
  sidekickPreviewNeedsPdfConversion,
  sidekickPreviewStreamsFromUrl,
  sidekickWorkspaceFileUrl,
  type SidekickPreviewSource,
} from "@/lib/sidekick-preview";

/** Everything the site's `FileViewer` needs to draw one preview, plus the two
 *  URLs the viewer window's quiet row hands to the browser. */
export type SidekickPreviewFile = {
  fileName: string;
  mimeType: string;
  /** Base64 or decoded text for the viewers that read bytes; empty otherwise. */
  content: string;
  /** URL for the viewers that render from a URL (image, video, audio, PDF). */
  directUrl: string | undefined;
  /** What "Open in browser" hands to `window.open`, once it can be signed. */
  browserUrl: string | undefined;
  /** What "Download" points an anchor at: the same file with the gateway's
   *  attachment disposition on it, so the web view's own download handling
   *  saves it rather than navigating the window onto it. */
  downloadUrl: string | undefined;
  loading: boolean;
  error: string | null;
};

/**
 * Resolve one preview source into what `FileViewer` needs
 * (private-repo/1p/plans/sidekick/sections/24-side-panel.md, "Previews").
 *
 * Two transports, chosen the same way `FilePreviewPane` chooses them: anything
 * that streams (image, video, audio, PDF, and a deck as its converted PDF)
 * takes a signed workspace-file URL and never passes through the gateway
 * socket; everything else is downloaded through the workspace RPC and handed
 * over as bytes. An `image` source has its URL already and needs neither.
 *
 * The signing happens HERE, in the viewer window, rather than in the panel that
 * opened it: the panel builds the window's URL from identifiers and opens it
 * synchronously from the click, because an awaited round trip between a click
 * and a `window.open` is what a popup blocker and the companion's new-window
 * rule both refuse.
 */
export function useSidekickPreviewFile(source: SidekickPreviewSource | null): SidekickPreviewFile {
  const gateway = useGateway();
  const api = useJobsApi();

  const workspaceId = source?.kind === "workspace" ? source.workspaceId : null;
  const path = source?.kind === "workspace" ? source.path : null;
  const imageUrl = source?.kind === "image" ? source.url : null;

  const fileName = useMemo(() => (source ? sidekickPreviewFileName(source) : ""), [source]);
  const declaredMime = source?.kind === "workspace" ? source.mimeType : undefined;
  const asPdf = useMemo(
    () => (source?.kind === "workspace" ? sidekickPreviewNeedsPdfConversion(fileName, declaredMime) : false),
    [source?.kind, fileName, declaredMime],
  );
  const kind = useMemo(
    () => (source?.kind === "image" ? "image" : sidekickPreviewKind(fileName, declaredMime)),
    [source?.kind, fileName, declaredMime],
  );
  // A deck renders as the PDF the runtime converts it to, so the viewer is told
  // it is looking at a PDF rather than at a deck it has no renderer for.
  const mimeType = useMemo(() => {
    if (source?.kind === "image") {
      const inferred = sidekickPreviewMime(fileName);
      return inferred.startsWith("image/") ? inferred : "image/*";
    }
    if (asPdf) return "application/pdf";
    return sidekickPreviewMime(fileName, declaredMime);
  }, [source?.kind, fileName, declaredMime, asPdf]);

  const streams = sidekickPreviewStreamsFromUrl(kind);
  const unsignedUrl = useMemo(
    () =>
      workspaceId && path
        ? sidekickWorkspaceFileUrl(gateway.httpBaseUrl, workspaceId, path, {
            preview: asPdf ? "pdf" : undefined,
          })
        : null,
    [gateway, workspaceId, path, asPdf],
  );
  // The download asks for the file itself, never the converted preview: a deck
  // is shown as a PDF but saved as the deck it is.
  const unsignedDownloadUrl = useMemo(
    () =>
      workspaceId && path
        ? sidekickWorkspaceFileUrl(gateway.httpBaseUrl, workspaceId, path, {
            download: true,
            filename: fileName || undefined,
          })
        : null,
    [gateway, workspaceId, path, fileName],
  );

  const [signed, setSigned] = useState<{ view: string; download: string } | null>(null);
  useEffect(() => {
    setSigned(null);
    if (!unsignedUrl || !unsignedDownloadUrl) return;
    let cancelled = false;
    void Promise.all([gateway.signedUrl(unsignedUrl), gateway.signedUrl(unsignedDownloadUrl)]).then(
      ([view, download]) => {
        if (!cancelled) setSigned({ view, download });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [gateway, unsignedUrl, unsignedDownloadUrl]);

  const needsBytes = Boolean(workspaceId && path) && !streams;
  const [bytes, setBytes] = useState<{ content: string; mimeType: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);

  useEffect(() => {
    setBytes(null);
    setError(null);
    if (!needsBytes || !workspaceId || !path) {
      setDownloading(false);
      return;
    }
    let cancelled = false;
    setDownloading(true);
    api
      .downloadNamedWorkspaceFile(workspaceId, path)
      .then((result) => {
        if (cancelled) return;
        const served = result.mimeType || "application/octet-stream";
        const effective = served === "application/octet-stream" ? mimeType : served;
        setBytes({
          content: isTextMime(effective) ? decodeTextLossy(base64ToBytes(result.contentBase64)) : result.contentBase64,
          mimeType: effective,
        });
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setDownloading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, needsBytes, workspaceId, path, mimeType]);

  const directUrl = imageUrl ?? (streams ? (signed?.view ?? undefined) : undefined);
  // The browser window carries no token, so only a signed URL is worth handing
  // it. An image source already holds a URL the chat itself loaded.
  const browserUrl = imageUrl ?? signed?.view ?? undefined;
  const downloadUrl = imageUrl ?? signed?.download ?? undefined;
  const loading =
    Boolean(source) && ((streams && Boolean(workspaceId) && !signed) || (needsBytes && !bytes && !error));

  return {
    fileName,
    mimeType: bytes?.mimeType ?? mimeType,
    content: bytes?.content ?? "",
    directUrl,
    browserUrl,
    downloadUrl,
    loading: loading || downloading,
    error,
  };
}
