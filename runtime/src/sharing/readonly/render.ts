/**
 * A read-only copy as one HTML page: the snapshot and nothing else, readable
 * and inert. No script, no form, no outside request: every string is escaped,
 * the agent's Markdown is rendered with raw HTML off and only `http(s)` and
 * `mailto` links, a Markdown image becomes a plain link, and the snapshot's
 * own images and files are the only things the page fetches, from this route.
 * The response headers (`route.ts`) back this with a strict CSP.
 */

import MarkdownIt from "markdown-it";
import { READONLY_PAGE_CSS } from "./page-style.js";
import {
  READONLY_INLINE_IMAGE_TYPES,
  READONLY_ROUTE_PREFIX,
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

function fileHref(token: string, index: number): string {
  return `${READONLY_ROUTE_PREFIX}/${token}/f/${index}`;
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
    if (file.left) {
      others.push(`<span class="file">${name} <span class="size">(not included)</span></span>`);
    } else if (READONLY_INLINE_IMAGE_TYPES.has(file.mimeType)) {
      images.push(`<img src="${fileHref(token, index)}" alt="${name}" loading="lazy" decoding="async">`);
    } else {
      others.push(
        `<a class="file" href="${fileHref(token, index)}" download="${name}">${name} <span class="size">${formatBytes(file.bytes)}</span></a>`,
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

/** The whole page for a copy, with its file links under this token. */
export function renderReadonlyPage(snapshot: ReadonlySnapshot, token: string): string {
  const items = snapshot.items.map((item) => renderItem(snapshot, item, token)).join("\n");
  const title = escapeHtml(snapshot.title);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
<meta name="referrer" content="no-referrer">
<title>${title}</title>
<style>${READONLY_PAGE_CSS}</style>
</head>
<body>
<main class="page">
<header class="top">
<span class="kicker">Read-only copy</span>
<h1>${title}</h1>
<p class="meta">${escapeHtml(snapshot.operatorName)} with ${escapeHtml(snapshot.agentName)} · Copied ${formatTime(snapshot.takenAt)}</p>
</header>
<div class="thread">
${items || '<p class="empty">This copy holds no messages.</p>'}
</div>
<footer>A copy of a Player One chat, as it was when it was copied. Replies are not possible here.</footer>
</main>
</body>
</html>
`;
}
