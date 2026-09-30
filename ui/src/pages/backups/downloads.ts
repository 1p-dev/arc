// Backup parts download through the browser's own download manager, one plain
// link at a time. Nothing is read into page memory: a 512 MB part fetched into
// a Blob, or a zip of zips built in the tab, is what the old "Download all" did
// (and the importer then refused the zip it produced).

export interface DownloadLink {
  url: string;
  filename: string;
}

/** Clicks one prepared link. The link is same-origin (`/__files__/<token>/<name>`). */
export function clickDownload(link: DownloadLink, doc: Document = document): void {
  const anchor = doc.createElement("a");
  anchor.href = link.url;
  anchor.download = link.filename;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  doc.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

/**
 * Clicks each link in turn, a beat apart, so the browser queues them as
 * separate downloads instead of dropping all but the last. Returns a stop
 * function. The browser may ask once whether this site may download several
 * files; that prompt is the browser's, not ours.
 */
export function downloadInTurn(
  links: readonly DownloadLink[],
  options: { gapMs?: number; onEach?: (link: DownloadLink, index: number) => void; doc?: Document } = {},
): () => void {
  const gapMs = options.gapMs ?? 800;
  let stopped = false;
  const timers: number[] = [];
  links.forEach((link, index) => {
    timers.push(
      window.setTimeout(() => {
        if (stopped) return;
        clickDownload(link, options.doc);
        options.onEach?.(link, index);
      }, index * gapMs),
    );
  });
  return () => {
    stopped = true;
    for (const timer of timers) window.clearTimeout(timer);
  };
}
