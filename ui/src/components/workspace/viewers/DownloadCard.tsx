import { useEffect, useState } from "react";
import { Download, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { formatBytes } from "@/lib/bytes";
import { base64ByteLength, base64ToBytes } from "@/lib/file-mime";
import { WORKSPACE_LINK_ICONS, fileKindLabel, workspaceLinkKind } from "@/lib/workspace-link-kind";
import { saveBlob } from "@/lib/workspace-pdf";
import { cn } from "@/lib/utils";

async function saveFile(name: string, content: string, directUrl?: string, directUrlToken?: string): Promise<void> {
  if (directUrl && !directUrlToken) {
    const link = document.createElement("a");
    link.href = directUrl;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    return;
  }
  if (directUrl) {
    const res = await fetch(directUrl, { headers: { Authorization: `Bearer ${directUrlToken}` } });
    if (!res.ok) throw new Error(`The download failed (${res.status}).`);
    saveBlob(await res.blob(), name);
    return;
  }
  const b64 = content.startsWith("data:") ? content.slice(content.indexOf(",") + 1) : content;
  saveBlob(new Blob([base64ToBytes(b64)], { type: "application/octet-stream" }), name);
}

/**
 * A linked file's size, from a one-byte range request: the answer's Content-Range carries the total, so a large
 * archive is never read to learn it. Undefined when the server does not say.
 */
async function fetchFileSize(url: string, token: string | undefined, signal: AbortSignal): Promise<number | undefined> {
  const headers: Record<string, string> = { Range: "bytes=0-0" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { headers, signal });
  const total = /\/(\d+)$/.exec(res.headers.get("Content-Range") ?? "")?.[1];
  const length = res.status === 200 ? res.headers.get("Content-Length") : null;
  // A server that ignores the range sends the whole file: stop it once the headers are in.
  void res.body?.cancel().catch(() => {});
  const size = Number(total ?? length ?? Number.NaN);
  return Number.isFinite(size) ? size : undefined;
}

/**
 * What a file with no viewer shows: an archive, an installer, a disk image, any other binary. There is nothing to
 * preview, so the download is the view: the file's icon, name, kind and size, and one Download button.
 */
export default function DownloadCard({
  content,
  fileName,
  directUrl,
  directUrlToken,
  className,
}: {
  content: string;
  fileName?: string;
  directUrl?: string;
  directUrlToken?: string;
  className?: string;
}) {
  const [busy, setBusy] = useState(false);
  const name = fileName?.replace(/\\/g, "/").split("/").pop() || "file";
  const Icon = WORKSPACE_LINK_ICONS[workspaceLinkKind({ path: name, preview: "standard" })];
  const [linkedSize, setLinkedSize] = useState<number | undefined>(undefined);
  const size = directUrl ? linkedSize : base64ByteLength(content);

  useEffect(() => {
    setLinkedSize(undefined);
    if (!directUrl) return;
    const controller = new AbortController();
    fetchFileSize(directUrl, directUrlToken, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setLinkedSize(next);
      })
      .catch(() => {
        // No size, then: the card reads without it.
      });
    return () => controller.abort();
  }, [directUrl, directUrlToken]);
  const canDownload = Boolean(directUrl || content);

  const download = () => {
    setBusy(true);
    saveFile(name, content, directUrl, directUrlToken)
      .catch((err) => toast.error(err instanceof Error ? err.message : "The download failed."))
      .finally(() => setBusy(false));
  };

  return (
    <div className={cn("flex h-full min-h-[320px] w-full items-center justify-center p-6", className)}>
      <div className="flex w-full max-w-xs flex-col items-center gap-4 rounded-2xl bg-card px-6 py-7 text-center shadow-surface">
        <div className="flex h-14 w-14 items-center justify-center rounded-xl bg-sidebar">
          <Icon className="h-7 w-7 text-brand-icon" strokeWidth={1.75} aria-hidden="true" />
        </div>
        <div className="min-w-0 max-w-full space-y-0.5">
          <p className="truncate text-sm font-medium text-foreground" title={name}>
            {name}
          </p>
          <p className="text-xs text-muted-foreground">
            {size !== undefined ? `${fileKindLabel(name)} · ${formatBytes(size)}` : fileKindLabel(name)}
          </p>
        </div>
        <Button
          size="sm"
          className="h-8 gap-1.5 px-4 text-xs"
          onClick={download}
          disabled={!canDownload || busy}
          aria-label={`Download ${name}`}
        >
          {busy ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Download aria-hidden="true" />}
          Download
        </Button>
      </div>
    </div>
  );
}
