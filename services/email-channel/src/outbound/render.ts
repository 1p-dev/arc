// Markdown -> multipart (text + html) render.
//
// Strategy: agent replies in markdown. We send the markdown source verbatim as
// the text/plain part and a rendered HTML version as text/html. marked does
// the HTML with sensible defaults; we wrap it in a minimal styled shell so
// mail clients render monospace / lists / quotes properly.

import { marked } from "marked";

const HTML_SHELL_OPEN = `<!doctype html>
<html><head><meta charset="utf-8"><style>
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-size:14px;line-height:1.5;color:#1f2328;max-width:640px}
pre{background:#f6f8fa;padding:12px;border-radius:6px;overflow-x:auto;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:13px}
code{background:#f6f8fa;padding:2px 4px;border-radius:3px;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:13px}
pre code{background:transparent;padding:0}
blockquote{margin:0;padding:0 12px;border-left:3px solid #d0d7de;color:#57606a}
a{color:#0969da}
</style></head><body>`;

const HTML_SHELL_CLOSE = `</body></html>`;

marked.setOptions({ gfm: true, breaks: false });

export type RenderedEmailBody = {
  text: string;
  html: string;
};

export async function renderBody(markdown: string): Promise<RenderedEmailBody> {
  const inner = await marked.parse(markdown, { async: true });
  return {
    text: markdown,
    html: `${HTML_SHELL_OPEN}${inner}${HTML_SHELL_CLOSE}`,
  };
}
