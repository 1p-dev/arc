/**
 * A read-only copy as one HTML page: the snapshot and nothing else, readable
 * and inert. No form, no outside request, and no script but a Live page's one
 * fixed script that follows the chat in place (`follow-script.ts`), allowed by
 * its hash: every string is escaped,
 * the agent's Markdown is rendered with raw HTML off and only `http(s)` and
 * `mailto` links, a Markdown image becomes a plain link, and the snapshot's
 * own images and files are the only things the page fetches, from this route.
 * The response headers (`route.ts`) back this with a strict CSP.
 */

import MarkdownIt from "markdown-it";
import { readonlyFileAddress } from "./file-id.js";
import { READONLY_FOLLOW_SCRIPT } from "./follow-script.js";
import { READONLY_PAGE_CSS } from "./page-style.js";
import {
  READONLY_INLINE_IMAGE_TYPES,
  READONLY_LIVE_PAGE_REFRESH_SECONDS,
  READONLY_ROUTE_PREFIX,
  type ReadonlyAccess,
  type ReadonlyFile,
  type ReadonlySnapshot,
} from "./types.js";

const SAFE_LINK = /^(https?:|mailto:)/i;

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
  md.validateLink = (url: string) => SAFE_LINK.test(url.trim());
  const defaultLinkOpen =
    md.renderer.rules.link_open ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    tokens[idx]?.attrSet("rel", "noopener noreferrer nofollow ugc");
    tokens[idx]?.attrSet("target", "_blank");
    return defaultLinkOpen(tokens, idx, options, env, self);
  };
  // A Markdown image would be a request to somewhere else: it is drawn as a link to it.
  md.renderer.rules.image = (tokens, idx) => {
    const image = tokens[idx];
    const src = image?.attrGet("src") ?? "";
    const alt = escapeHtml(image?.content || src);
    return SAFE_LINK.test(src)
      ? `<a href="${escapeHtml(src)}" rel="noopener noreferrer nofollow ugc" target="_blank">${alt}</a>`
      : alt;
  };
  return md;
}

const markdown = createMarkdown();

function formatTime(at: number | null): string {
  if (at === null) {
    return "";
  }
  const date = new Date(at);
  const text = new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  }).format(date);
  return `<time datetime="${date.toISOString()}">${escapeHtml(text)} UTC</time>`;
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

function renderFiles(indexes: readonly number[], files: readonly ReadonlyFile[], token: string): string {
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
      others.push(`<span class="file">${name} <span class="size">(not included)</span></span>`);
    } else if (READONLY_INLINE_IMAGE_TYPES.has(file.mimeType)) {
      images.push(`<img src="${fileHref(token, address)}" alt="${name}" loading="lazy" decoding="async">`);
    } else {
      others.push(
        `<a class="file" href="${previewHref(token, address)}">${name} <span class="size">${formatBytes(file.bytes)}</span></a>`,
      );
    }
  }
  return [
    images.length > 0 ? `<div class="images">${images.join("")}</div>` : "",
    others.length > 0 ? `<div class="files">${others.join("")}</div>` : "",
  ].join("");
}

function renderItem(snapshot: ReadonlySnapshot, item: ReadonlySnapshot["items"][number], token: string): string {
  switch (item.kind) {
    case "operator":
      return `<section class="op" aria-label="${escapeHtml(snapshot.operatorName)}">${who(snapshot.operatorName)}${
        item.text ? `<div class="bubble">${escapeHtml(item.text)}</div>` : ""
      }${renderFiles(item.files, snapshot.files, token)}</section>`;
    case "agent": {
      const chunks: string[] = [];
      // Steps shown by name only sit together on one line, as the chat draws a run of them.
      let names: string[] = [];
      const flushNames = () => {
        if (names.length > 0) {
          chunks.push(`<div class="tool">${names.join("")}</div>`);
          names = [];
        }
      };
      for (const part of item.parts) {
        if (part.type === "tool" && part.input === undefined && part.output === undefined) {
          const label = `${escapeHtml(part.name)}${part.failed ? " (failed)" : ""}`;
          names.push(`<span class="step${part.failed ? " failed" : ""}">${label}</span>`);
          continue;
        }
        flushNames();
        if (part.type === "text") {
          chunks.push(markdown.render(part.text));
        } else if (part.type === "image") {
          chunks.push(renderFiles([part.file], snapshot.files, token));
        } else {
          const label = `${escapeHtml(part.name)}${part.failed ? " (failed)" : ""}`;
          chunks.push(
            `<details class="step-detail"><summary>${label}</summary>${
              part.input ? `<div class="label">Input</div><pre><code>${escapeHtml(part.input)}</code></pre>` : ""
            }${part.output ? `<div class="label">Output</div><pre><code>${escapeHtml(part.output)}</code></pre>` : ""}</details>`,
          );
        }
      }
      flushNames();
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
 * How a copy is opened and whether it follows the chat: read from the copy at
 * each request, never from the snapshot. `version` names what the page was
 * drawn from (the route's ETag), so a Live page asks only for a newer one.
 */
export type ReadonlyPageMode = { live: boolean; access: ReadonlyAccess; version?: string };

const ACCESS_WORDS: Readonly<Record<ReadonlyAccess, string>> = {
  anyone: "Anyone with the link can read this",
  signed_in: "Only people signed in to this instance can read this",
};

/**
 * The page's head: the one stylesheet, never indexed, no referrer. A Live page
 * follows the chat by its script; a browser that runs none reloads it instead.
 */
function head(title: string, mode: ReadonlyPageMode): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
<meta name="referrer" content="no-referrer">
${mode.live ? `<noscript><meta http-equiv="refresh" content="${READONLY_LIVE_PAGE_REFRESH_SECONDS}"></noscript>\n` : ""}<title>${title}</title>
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
function followScript(mode: ReadonlyPageMode): string {
  return mode.live ? `<script>${READONLY_FOLLOW_SCRIPT}</script>\n` : "";
}

function pageHref(token: string): string {
  return `${READONLY_ROUTE_PREFIX}/${token}`;
}

/** The files offered for preview, each opening its own preview page. */
function renderShared(snapshot: ReadonlySnapshot, token: string): string {
  const rows = (snapshot.shared ?? []).flatMap((index) => {
    const file = snapshot.files[index];
    if (!file || file.left) {
      return [];
    }
    return [
      `<a class="file" href="${previewHref(token, readonlyFileAddress(snapshot.files, index))}">${escapeHtml(file.name)} <span class="size">${formatBytes(file.bytes)}</span></a>`,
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
  const items = snapshot.items.map((item) => renderItem(snapshot, item, token)).join("\n");
  const title = escapeHtml(snapshot.title);
  const kicker = mode.live ? "Live" : "Read-only copy";
  const taken = mode.live ? "Updated" : "Copied";
  return `${head(title, mode)}
<body>
${mainOpen(mode, "thread")}
<header class="top">
<span class="kicker">${kicker}</span>
<h1>${title}</h1>
<p class="meta">${escapeHtml(snapshot.operatorName)} with ${escapeHtml(snapshot.agentName)} · ${taken} ${formatTime(snapshot.takenAt)}</p>
${mode.live ? '<p class="meta live">Live: new messages appear here as the chat goes on.</p>\n' : ""}<p class="meta">${ACCESS_WORDS[mode.access]}. Replies are not possible here.</p>
</header>
${renderShared(snapshot, token)}
<div class="thread">
${items || '<p class="empty">This copy holds no messages.</p>'}
</div>
<footer>${
    mode.live
      ? "A Live copy of a Player One chat. Stored secrets are hidden; one stored after an update is hidden from the next update on, and what an earlier update showed cannot be recalled."
      : "A copy of a Player One chat, as it was when it was copied. Stored secrets are hidden."
  }</footer>
</main>
${followScript(mode)}</body>
</html>
`;
}

const MARKDOWN_NAME = /\.(md|markdown|mdx)$/i;

/**
 * One file's preview page, drawn here and inert: an image shown, Markdown
 * rendered with raw HTML off, any other text shown as text, and anything else
 * (a PDF, a document, a binary) offered as a download only, since nothing is
 * ever rendered by a viewer this page would have to trust.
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
  let body: string;
  if (file && READONLY_INLINE_IMAGE_TYPES.has(file.mimeType)) {
    body = `<div class="images"><img src="${fileHref(token, address)}" alt="${name}"></div>`;
  } else if (file?.mimeType === "text/plain" && MARKDOWN_NAME.test(file.name)) {
    body = `<div class="agent"><div class="body">${markdown.render(bytes.toString("utf8"))}</div></div>`;
  } else if (file?.mimeType === "text/plain") {
    body = `<pre><code>${escapeHtml(bytes.toString("utf8"))}</code></pre>`;
  } else {
    body = '<p class="empty">This file cannot be shown here. Download it to open it.</p>';
  }
  return `${head(name, mode)}
<body>
${mainOpen(mode, "file")}
<header class="top">
<a class="back" href="${pageHref(token)}">Back to ${escapeHtml(snapshot.title)}</a>
<h1>${name}</h1>
${mode.live ? '<p class="meta live">Live: this file follows the chat as it changes.</p>\n' : ""}<div class="files">${download}</div>
</header>
${body}
</main>
${followScript(mode)}</body>
</html>
`;
}
