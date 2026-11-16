/**
 * A read-only copy as one HTML page: the snapshot and nothing else, readable
 * and inert. No form, no outside request, and no script but the page's one
 * fixed script (`follow-script.ts`), allowed by its hash, which opens the
 * copy's files in a panel and, on a Live page, follows the chat in place:
 * every string is escaped,
 * the agent's Markdown is rendered with raw HTML off and only `http(s)` and
 * `mailto` links, a `workspace://` link to a file the copy offers becomes a
 * link to that file's preview here (any other is plain text), a Markdown
 * image becomes a plain link, and the snapshot's own images and files are the
 * only things the page fetches, from this route. A file the operator does not
 * share is named and never linked.
 * The response headers (`route.ts`) back this with a strict CSP.
 */

import { createHash } from "node:crypto";
import MarkdownIt from "markdown-it";
import { stripProgressNoteLines } from "../../shared/text/progress-notes.js";
import { readonlyFileAddress, readonlyRefId } from "./file-id.js";
import { workspaceLinkPick } from "./files.js";
import { READONLY_PAGE_SCRIPT } from "./page-script.js";
import { READONLY_PAGE_CSS } from "./page-style.js";
import { isViewablePdf } from "./pdf.js";
import {
  READONLY_INLINE_IMAGE_TYPES,
  READONLY_LIVE_PAGE_REFRESH_SECONDS,
  READONLY_ROUTE_PREFIX,
  type ReadonlyAccess,
  type ReadonlySnapshot,
} from "./types.js";

/** What a Live page says it does, in the header and under a file. */
const LIVE_WORDS = "Live: updates as the chat continues";

const SAFE_LINK = /^(https?:|mailto:)/i;
const WORKSPACE_LINK = /^workspace:\/\//i;

/** What the Markdown renderer needs of the page: where a `workspace://` link goes, if anywhere. */
type MarkdownEnv = { fileLink?: (href: string) => { href: string; id: string } | null };

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function createMarkdown(): MarkdownIt {
  const md = new MarkdownIt({ html: false, linkify: true, breaks: false });
  md.validateLink = (url: string) => SAFE_LINK.test(url.trim()) || WORKSPACE_LINK.test(url.trim());
  const defaultLinkOpen =
    md.renderer.rules.link_open ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  const defaultLinkClose =
    md.renderer.rules.link_close ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  md.renderer.rules.link_open = (tokens, idx, options, env: MarkdownEnv, self) => {
    const link = tokens[idx];
    const href = link?.attrGet("href") ?? "";
    if (WORKSPACE_LINK.test(href)) {
      // A file the copy offers opens here; any other workspace link is its text alone.
      const target = env?.fileLink?.(href) ?? null;
      if (!target) {
        link?.attrSet("data-dropped", "1");
        return "";
      }
      return `<a class="file-ref" href="${escapeHtml(target.href)}" data-file="${escapeHtml(target.id)}">`;
    }
    link?.attrSet("rel", "noopener noreferrer nofollow ugc");
    link?.attrSet("target", "_blank");
    return defaultLinkOpen(tokens, idx, options, env, self);
  };
  md.renderer.rules.link_close = (tokens, idx, options, env: MarkdownEnv, self) => {
    // The open that matches this close is the nearest unmatched one before it.
    let depth = 0;
    for (let i = idx - 1; i >= 0; i -= 1) {
      const prior = tokens[i];
      if (prior?.type === "link_close") {
        depth += 1;
      } else if (prior?.type === "link_open") {
        if (depth === 0) {
          return prior.attrGet("data-dropped") ? "" : defaultLinkClose(tokens, idx, options, env, self);
        }
        depth -= 1;
      }
    }
    return defaultLinkClose(tokens, idx, options, env, self);
  };
  // A Markdown image would be a request to somewhere else: it is drawn as a link to it, or to the
  // file's preview here when it names a file the copy offers.
  md.renderer.rules.image = (tokens, idx, _options, env: MarkdownEnv) => {
    const image = tokens[idx];
    const src = image?.attrGet("src") ?? "";
    const alt = escapeHtml(image?.content || src);
    if (WORKSPACE_LINK.test(src)) {
      // Named by its alt text alone: a workspace path is never drawn.
      const label = escapeHtml(image?.content || "Image");
      const target = env?.fileLink?.(src) ?? null;
      return target
        ? `<a class="file-ref" href="${escapeHtml(target.href)}" data-file="${escapeHtml(target.id)}">${label}</a>`
        : label;
    }
    return SAFE_LINK.test(src)
      ? `<a href="${escapeHtml(src)}" rel="noopener noreferrer nofollow ugc" target="_blank">${alt}</a>`
      : alt;
  };
  return md;
}

const markdown = createMarkdown();

/** "16 Nov", with the year only when it is not this year. */
function formatDay(at: number, now: number): string {
  const date = new Date(at);
  const sameYear = date.getUTCFullYear() === new Date(now).getUTCFullYear();
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    ...(sameYear ? {} : { year: "numeric" }),
    timeZone: "UTC",
  }).format(date);
}

/**
 * The line under the title, for the reader: who shared the chat, and whether
 * it follows the chat ("Shared by Frank · Live: ...") or is a snapshot ("A
 * snapshot shared by Frank on 16 Nov"). `text` is the plain words, also the
 * link preview's description; `html` is the same, escaped, with the date as a
 * `<time>`.
 */
function sharedLine(snapshot: ReadonlySnapshot, mode: ReadonlyPageMode): { text: string; html: string } {
  const name = snapshot.operatorName;
  if (mode.live) {
    const text = `Shared by ${name} · ${LIVE_WORDS}`;
    return { text, html: escapeHtml(text) };
  }
  if (!(snapshot.takenAt > 0)) {
    const text = `A snapshot shared by ${name}`;
    return { text, html: escapeHtml(text) };
  }
  const day = formatDay(snapshot.takenAt, mode.now ?? Date.now());
  return {
    text: `A snapshot shared by ${name} on ${day}`,
    html: `A snapshot shared by ${escapeHtml(name)} on <time datetime="${new Date(snapshot.takenAt).toISOString()}">${escapeHtml(day)}</time>`,
  };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function initial(name: string): string {
  return escapeHtml(Array.from(name.trim())[0]?.toUpperCase() ?? "?");
}

function who(name: string): string {
  return `<div class="who"><span class="face" aria-hidden="true">${initial(name)}</span><span>${escapeHtml(name)}</span></div>`;
}

/** A file's bytes and its preview, by its address: the same at every snapshot, never its place. */
function fileHref(token: string, address: string): string {
  return `${READONLY_ROUTE_PREFIX}/${token}/f/${address}`;
}

function previewHref(token: string, address: string): string {
  return `${READONLY_ROUTE_PREFIX}/${token}/p/${address}`;
}

/** A verified PDF for the browser's own viewer (`pdf.ts`). */
function viewHref(token: string, address: string): string {
  return `${READONLY_ROUTE_PREFIX}/${token}/v/${address}`;
}

/** A short name for a file's bytes, so a Live update of a PDF that did not change keeps the reader's place in it. */
function bytesVersion(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("base64url").slice(0, 16);
}

/** What drawing one page of a copy needs beyond the snapshot. */
type PageContext = {
  snapshot: ReadonlySnapshot;
  token: string;
  /** The files the operator does not share, by address: named, never linked. */
  excluded: ReadonlySet<string>;
  env: MarkdownEnv;
};

function contextOf(snapshot: ReadonlySnapshot, token: string, mode: ReadonlyPageMode): PageContext {
  const excluded = new Set(mode.excluded ?? []);
  // A workspace link opens the file it names when the copy offers it and it is shared.
  const offered = new Set(
    (snapshot.shared ?? []).flatMap((index) => {
      const file = snapshot.files[index];
      return file && !file.left ? [readonlyFileAddress(snapshot.files, index)] : [];
    }),
  );
  const localId = mode.localId;
  const fileLink = (href: string) => {
    const pick = localId ? workspaceLinkPick(href) : null;
    const id = pick && localId ? readonlyRefId(localId, pick) : null;
    return id && offered.has(id) && !excluded.has(id) ? { href: previewHref(token, id), id } : null;
  };
  return { snapshot, token, excluded, env: { fileLink } };
}

function renderFiles(indexes: readonly number[], ctx: PageContext): string {
  const { snapshot, token } = ctx;
  const files = snapshot.files;
  const images: string[] = [];
  const others: string[] = [];
  for (const index of indexes) {
    const file = files[index];
    if (!file) {
      continue;
    }
    const name = escapeHtml(file.name);
    const address = readonlyFileAddress(files, index);
    if (file.left) {
      const why = file.left === "too_large" ? "too large to show" : "no longer available";
      others.push(`<span class="file">${name} <span class="size">(${why})</span></span>`);
    } else if (ctx.excluded.has(address)) {
      others.push(`<span class="file">${name} <span class="size">(not shared)</span></span>`);
    } else if (READONLY_INLINE_IMAGE_TYPES.has(file.mimeType)) {
      images.push(`<img src="${fileHref(token, address)}" alt="${name}" loading="lazy" decoding="async">`);
    } else {
      others.push(
        `<a class="file" href="${previewHref(token, address)}" data-file="${escapeHtml(address)}">${name} <span class="size">${formatBytes(file.bytes)}</span></a>`,
      );
    }
  }
  return [
    images.length > 0 ? `<div class="images">${images.join("")}</div>` : "",
    others.length > 0 ? `<div class="files">${others.join("")}</div>` : "",
  ].join("");
}

function renderItem(ctx: PageContext, item: ReadonlySnapshot["items"][number]): string {
  const { snapshot } = ctx;
  switch (item.kind) {
    case "operator":
      return `<section class="op" aria-label="${escapeHtml(snapshot.operatorName)}">${who(snapshot.operatorName)}${
        item.text ? `<div class="bubble">${escapeHtml(item.text)}</div>` : ""
      }${renderFiles(item.files, ctx)}</section>`;
    case "agent": {
      // Text and images only: a tool step an older build kept in a snapshot is never drawn.
      const chunks: string[] = [];
      for (const part of item.parts) {
        if (part.type === "text") {
          // A snapshot an older build took may still hold progress notes: a reader never sees them.
          const text = stripProgressNoteLines(part.text).trim();
          if (text) {
            chunks.push(markdown.render(text, ctx.env));
          }
        } else if (part.type === "image") {
          chunks.push(renderFiles([part.file], ctx));
        }
      }
      if (chunks.length === 0) {
        return "";
      }
      const body = chunks.join("");
      return `<section class="agent" aria-label="${escapeHtml(snapshot.agentName)}">${who(snapshot.agentName)}<div class="body">${body}</div></section>`;
    }
    case "other":
      return `<section class="agent" aria-label="${escapeHtml(item.from)}">${who(item.from)}<div class="label">Message between agents</div><div class="other">${escapeHtml(item.text)}</div></section>`;
    case "others": {
      const count = item.count === 1 ? "1 message" : `${item.count} messages`;
      return `<p class="others">${escapeHtml(item.from.join(", "))} · ${count} between agents</p>`;
    }
  }
}

/**
 * How a copy is opened, whether it follows the chat and which of its files
 * are not shared: read from the copy at each request, never from the
 * snapshot. `version` names what the page was drawn from (the route's ETag),
 * so a Live page asks only for a newer one; `localId` maps a message's
 * `workspace://` link to the file's address in this copy.
 */
export type ReadonlyPageMode = {
  live: boolean;
  access: ReadonlyAccess;
  version?: string;
  excluded?: readonly string[];
  localId?: string;
  /** The clock, for a date's year; the time of the request when absent. */
  now?: number;
};

const SITE_NAME = "Player One";

/**
 * The page's head: the one stylesheet, never indexed, no referrer. A Live page
 * follows the chat by its script; a browser that runs none reloads it instead.
 */
function head(title: string, description: string, mode: ReadonlyPageMode): string {
  const shown = escapeHtml(title);
  const about = escapeHtml(description);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
<meta name="referrer" content="no-referrer">
<meta name="description" content="${about}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="${SITE_NAME}">
<meta property="og:title" content="${shown}">
<meta property="og:description" content="${about}">
${mode.live ? `<noscript><meta http-equiv="refresh" content="${READONLY_LIVE_PAGE_REFRESH_SECONDS}"></noscript>\n` : ""}<title>${shown} · ${SITE_NAME}</title>
<style>${READONLY_PAGE_CSS}</style>
</head>`;
}

/** The page's `<main>`: on a Live page it names what it follows and the version it was drawn at, for its script. */
function mainOpen(mode: ReadonlyPageMode, follows: "thread" | "file"): string {
  return mode.live
    ? `<main class="page" data-live="${follows}" data-version="${escapeHtml(mode.version ?? "")}">`
    : '<main class="page">';
}

/** The one script, after `<main>` and never inside it, so the content it swaps in can never carry it. */
function followScript(): string {
  return `<script>${READONLY_PAGE_SCRIPT}</script>\n`;
}

function pageHref(token: string): string {
  return `${READONLY_ROUTE_PREFIX}/${token}`;
}

/** The chat's shared files, each opening in the page's panel (or its own preview page with no script). */
function renderShared(ctx: PageContext): string {
  const { snapshot, token } = ctx;
  const rows = (snapshot.shared ?? []).flatMap((index) => {
    const file = snapshot.files[index];
    const address = readonlyFileAddress(snapshot.files, index);
    if (!file || file.left || ctx.excluded.has(address)) {
      return [];
    }
    return [
      `<a class="file" href="${previewHref(token, address)}" data-file="${escapeHtml(address)}">${escapeHtml(file.name)} <span class="size">${formatBytes(file.bytes)}</span></a>`,
    ];
  });
  return rows.length > 0
    ? `<section class="shared" aria-label="Files"><div class="label">Files</div><div class="files">${rows.join("")}</div></section>`
    : "";
}

/** The whole page for a copy, with its file links under this token. */
export function renderReadonlyPage(
  snapshot: ReadonlySnapshot,
  token: string,
  mode: ReadonlyPageMode = { live: false, access: "anyone" },
): string {
  const ctx = contextOf(snapshot, token, mode);
  const items = snapshot.items.map((item) => renderItem(ctx, item)).join("\n");
  const title = escapeHtml(snapshot.title);
  const kicker = mode.live ? "Live" : "Snapshot";
  const line = sharedLine(snapshot, mode);
  return `${head(snapshot.title, line.text, mode)}
<body>
${mainOpen(mode, "thread")}
<header class="top">
<span class="kicker">${kicker}</span>
<h1>${title}</h1>
<p class="meta${mode.live ? " live" : ""}">${line.html}</p>
</header>
${renderShared(ctx)}
<div class="thread">
${items || '<p class="empty">No messages yet.</p>'}
</div>
<footer>A read-only view of a Player One chat. Replies are not possible here.</footer>
</main>
${followScript()}</body>
</html>
`;
}

const MARKDOWN_NAME = /\.(md|markdown|mdx)$/i;

/**
 * One file's preview page, drawn here and inert: an image shown, Markdown
 * rendered with raw HTML off, any other text shown as text, a verified PDF in
 * the browser's own viewer (framed from `/v/`, with a link to open it in a tab
 * of its own, for a browser that shows none in a page), and anything else (a
 * document, a binary) offered as a download only.
 */
export function renderReadonlyPreview(
  snapshot: ReadonlySnapshot,
  index: number,
  token: string,
  bytes: Buffer,
  mode: ReadonlyPageMode = { live: false, access: "anyone" },
): string {
  const file = snapshot.files[index];
  const address = readonlyFileAddress(snapshot.files, index);
  const name = escapeHtml(file?.name ?? "File");
  const download = `<a class="file" href="${fileHref(token, address)}" download="${name}">Download ${name} <span class="size">${formatBytes(file?.bytes ?? bytes.length)}</span></a>`;
  const pdf = isViewablePdf(file, bytes);
  const view = viewHref(token, address);
  const open = pdf
    ? `<a class="file" href="${view}" target="_blank" rel="noopener noreferrer">Open in a new tab</a>`
    : "";
  let body: string;
  if (pdf) {
    body = `<div class="pdf" data-version="${bytesVersion(bytes)}"><iframe src="${view}" title="${name}"></iframe></div>`;
  } else if (file && READONLY_INLINE_IMAGE_TYPES.has(file.mimeType)) {
    body = `<div class="images"><img src="${fileHref(token, address)}" alt="${name}"></div>`;
  } else if (file?.mimeType === "text/plain" && MARKDOWN_NAME.test(file.name)) {
    body = `<div class="agent"><div class="body">${markdown.render(bytes.toString("utf8"))}</div></div>`;
  } else if (file?.mimeType === "text/plain") {
    body = `<pre><code>${escapeHtml(bytes.toString("utf8"))}</code></pre>`;
  } else {
    body = '<p class="empty">No preview for this file. Download it to open it.</p>';
  }
  const from = `Shared by ${snapshot.operatorName} in “${snapshot.title}”`;
  return `${head(file?.name ?? "File", from, mode)}
<body>
${mainOpen(mode, "file")}
<header class="top">
<a class="back" href="${pageHref(token)}">Back to ${escapeHtml(snapshot.title)}</a>
<h1>${name}</h1>
${mode.live ? `<p class="meta live">${LIVE_WORDS}</p>\n` : ""}</header>
<div class="preview"><div class="files">${download}${open}</div>
${body}
</div>
</main>
${followScript()}</body>
</html>
`;
}
