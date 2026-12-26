import { useEffect, useRef, type MutableRefObject } from "react";
import { htmlAssetRefs } from "@/components/workspace/html-asset-urls";
import { classifyMarkdownLink, dirnameOf, normaliseWorkspaceRelativePath } from "@/components/workspace/resolveMarkdownLink";
import { useJobsApi } from "@/gateway/jobsApi";
import { decodeDownloadedFile } from "@/lib/file-mime";
import { pathInSite } from "@/lib/hosted-page-location";

/**
 * Which workspace files a hosted page is made of. The page is served from an address of its own, so its frame can't be
 * read; the runtime names the site's folder in its workspace (`panels.get`, the tab's `folder`), and the page's file
 * and what it loads are read from there, as a file tab reads them.
 */

const NO_PATHS: ReadonlySet<string> = new Set();

const inFolder = (folder: string, path: string) => (folder ? `${folder}/${path}` : path);

/**
 * The workspace file behind a hosted page's address (`/__files__/<site>/...`, on any host), or null for no such page.
 * The page itself names the address, so the path is settled inside the site before the folder goes in front of it.
 */
export function hostedPageFile(address: string, folder: string | undefined): string | null {
  if (folder === undefined) return null;
  let pathname: string;
  try {
    pathname = new URL(address, "http://same-site.invalid").pathname;
  } catch {
    return null;
  }
  const match = /^\/__files__\/[^/]+(?:\/(.*))?$/.exec(pathname);
  const path = match ? pathInSite(match[1] ?? "") : null;
  if (path === null) return null;
  // A folder's address answers with its index.html.
  const file = normaliseWorkspaceRelativePath(path === "" || path.endsWith("/") ? `${path}index.html` : path);
  return file ? inFolder(folder, file) : null;
}

/** The files of the site in `folder` that its page `page` loads. Nothing outside the folder is served, so none counts. */
export function hostedPageAssets(html: string, page: string, folder: string): Set<string> {
  const paths = new Set<string>();
  const pageDir = dirnameOf(folder ? page.slice(folder.length + 1) : page);
  for (const ref of htmlAssetRefs(html)) {
    // From the root of the host, which is above the site.
    if (/^\s*[/\\]/.test(ref)) continue;
    const link = classifyMarkdownLink(pageDir, ref);
    if (link?.kind === "workspace") paths.add(inFolder(folder, link.path));
  }
  return paths;
}

/** The files `page` loads, read again whenever its frame is (`frameKey`). Empty until read, or when it can't be. */
export function useHostedPageAssets(
  workspaceId: string | null,
  page: string | null,
  folder: string,
  frameKey: string,
): MutableRefObject<ReadonlySet<string>> {
  const api = useJobsApi();
  const assets = useRef<ReadonlySet<string>>(NO_PATHS);
  const readFor = useRef<string | null>(null);
  useEffect(() => {
    // Another page's files are not this one's; the same page keeps what it had until it is read again.
    if (readFor.current !== page) assets.current = NO_PATHS;
    readFor.current = page;
    if (!workspaceId || !page) return;
    let cancelled = false;
    api.downloadNamedWorkspaceFile(workspaceId, page).then(
      (file) => {
        if (!cancelled) assets.current = hostedPageAssets(decodeDownloadedFile(file.contentBase64, "text/html").content, page, folder);
      },
      () => { /* the page's own file is still watched */ },
    );
    return () => {
      cancelled = true;
    };
  }, [api, workspaceId, page, folder, frameKey]);
  return assets;
}
