// Backup files download through the browser's own download manager, one plain
// link at a time. Nothing is read into page memory: a 512 MB part fetched into
// a Blob, or a zip of zips built in the tab, is what the old "Download all" did
// (and the importer then refused the zip it produced). Taking a whole set is
// set-download.tsx's: one file, or into a folder, never a burst of links.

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
