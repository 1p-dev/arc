/**
 * Relative-link resolution for the markdown file preview.
 *
 * A previewed markdown file is rendered inside the SPA at an opaque route (e.g.
 * `/chat/agent/main/aa/<uuid>`), so a bare `[x](./other.md)` would resolve
 * against that route in the browser and 404. These helpers reinterpret a
 * link's href against the previewed file's own workspace directory instead, so
 * siblings open in the preview pane and relative images stream from the
 * workspace -- no directory hosting required.
 */

export type ResolvedMarkdownLink =
  | { kind: "external"; href: string }
  | { kind: "anchor"; href: string }
  | { kind: "workspace"; path: string; hash: string };

// A URI scheme prefix: http:, https:, mailto:, tel:, data:, workspace:, ...
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Collapse `.`/`..` segments against the workspace root. Returns null if the
 * path escapes the root (a `..` that pops past the top) -- callers render such
 * links inert rather than leaking an out-of-workspace path.
 */
export function normaliseWorkspaceRelativePath(path: string): string | null {
  const out: string[] = [];
  for (const segment of path.replace(/\\/g, "/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(segment);
  }
  return out.join("/");
}

/** Directory portion of a workspace-relative file path (no trailing slash). */
export function dirnameOf(path: string): string {
  const normalised = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = normalised.lastIndexOf("/");
  return idx === -1 ? "" : normalised.slice(0, idx);
}

/**
 * Classify a markdown href found inside a previewed workspace file.
 *
 * @param baseDir  Directory of the file being rendered, workspace-relative with
 *                 no leading/trailing slash (e.g. "docs/guide"). Empty string
 *                 for a file at the workspace root.
 * @param rawHref  The href exactly as authored in the markdown.
 */
export function classifyMarkdownLink(baseDir: string, rawHref: string): ResolvedMarkdownLink | null {
  const href = rawHref.trim();
  if (!href) return null;

  // In-page anchors stay as-is (scroll within the rendered document).
  if (href.startsWith("#")) return { kind: "anchor", href };

  // Absolute URLs (http:, https:, mailto:, tel:, data:, ...) and
  // protocol-relative `//host` links are left to the browser untouched.
  if (SCHEME_RE.test(href) || href.startsWith("//")) return { kind: "external", href };

  // Split off a trailing fragment so `./other.md#section` keeps its anchor, and a query (`otto.webp?v=2`, a page's
  // cache-buster), which is no part of the file's name: the file is what comes before it.
  const hashIdx = href.indexOf("#");
  const beforeHash = hashIdx === -1 ? href : href.slice(0, hashIdx);
  const hash = hashIdx === -1 ? "" : href.slice(hashIdx);
  const queryIdx = beforeHash.indexOf("?");
  const pathRaw = queryIdx === -1 ? beforeHash : beforeHash.slice(0, queryIdx);

  // A leading slash is workspace-root-relative; everything else resolves
  // against the previewed file's directory.
  const joined = pathRaw.startsWith("/")
    ? safeDecode(pathRaw)
    : `${baseDir}/${safeDecode(pathRaw)}`;

  const path = normaliseWorkspaceRelativePath(joined);
  if (!path) return null;
  return { kind: "workspace", path, hash };
}
