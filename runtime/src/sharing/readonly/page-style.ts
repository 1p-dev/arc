/**
 * The read-only page's one stylesheet, in Player One's tokens (the UI's
 * `index.css`: the warm neutral page and card, the near-black primary, 16px
 * corners, light and dark by the reader's setting). Inline and fixed, so the
 * page's Content-Security-Policy allows exactly this text by its hash and no
 * other style, and no script at all.
 */

import { createHash } from "node:crypto";

export const READONLY_PAGE_CSS = `
:root{--bg:#fcfcfa;--fg:#111110;--card:#fff;--muted:#eae9e4;--muted-fg:#646360;--border:#edece7;--primary:#262523;--code:#f5f4f0;--shadow:0 2px 8px rgb(0 0 0/.06),0 0 32px rgb(0 0 0/.08);color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#242422;--fg:#edece9;--card:#30302f;--muted:#323130;--muted-fg:#a7a6a2;--border:#2e2d2b;--primary:#edece9;--code:#1b1b19;--shadow:0 0 0 1px rgb(255 255 255/.09),0 0 32px rgb(0 0 0/.5)}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
.page{max-width:48rem;margin:0 auto;padding:40px 16px 56px}
header.top{padding-bottom:20px;margin-bottom:24px;border-bottom:1px solid var(--border)}
.kicker{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:var(--muted-fg);background:var(--muted);border-radius:999px;padding:2px 10px}
h1{font-size:20px;line-height:1.35;font-weight:600;margin:12px 0 4px;overflow-wrap:anywhere}
.meta{font-size:12px;color:var(--muted-fg);margin:0}
.thread{display:flex;flex-direction:column;gap:20px}
.who{display:flex;align-items:center;gap:8px;font-size:12px;font-weight:600;margin-bottom:6px}
.who .face{width:24px;height:24px;border-radius:999px;display:inline-flex;align-items:center;justify-content:center;font-size:10px;font-weight:700;background:var(--muted);color:var(--fg)}
.op{display:flex;flex-direction:column;align-items:flex-end}
.op .who{justify-content:flex-end}
.op .files{justify-content:flex-end}
.bubble{max-width:min(36rem,100%);background:var(--card);border:1px solid var(--border);border-radius:16px;padding:8px 14px;font-size:15px;white-space:pre-wrap;overflow-wrap:anywhere}
.agent .body{min-width:0;overflow-wrap:anywhere}
.agent .body>:first-child{margin-top:0}
.agent .body>:last-child{margin-bottom:0}
.agent p,.agent ul,.agent ol,.agent blockquote,.agent table,.agent pre{margin:0 0 12px}
.agent a,.bubble a{color:inherit;text-decoration:underline;text-underline-offset:2px}
code{font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:var(--code);border-radius:6px;padding:1px 5px}
pre{background:var(--code);border-radius:12px;padding:10px 12px;overflow-x:auto;max-width:100%}
pre code{background:none;padding:0;white-space:pre}
blockquote{border-left:3px solid var(--border);padding-left:12px;color:var(--muted-fg)}
table{border-collapse:collapse;display:block;overflow-x:auto;max-width:100%}
th,td{border:1px solid var(--border);padding:4px 8px;text-align:left;font-size:14px}
.tool{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:4px 0 12px}
.step{display:inline-flex;align-items:center;gap:6px;max-width:100%;font-size:12px;color:var(--muted-fg);background:var(--muted);border-radius:8px;padding:2px 8px}
.step.failed{color:var(--fg)}
details.step-detail{margin:4px 0 12px;background:var(--card);border:1px solid var(--border);border-radius:12px;padding:6px 12px;font-size:13px}
details.step-detail summary{cursor:pointer;color:var(--muted-fg);font-size:12px;font-weight:600}
details.step-detail pre{margin:8px 0 4px;font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere}
.label{font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--muted-fg)}
.other{background:var(--card);border:1px solid var(--border);border-radius:16px;padding:10px 14px;font-size:14px;white-space:pre-wrap;overflow-wrap:anywhere}
.others{font-size:12px;color:var(--muted-fg);text-align:center}
.images{display:flex;flex-direction:column;align-items:inherit;gap:8px;margin-top:8px}
.images img{display:block;max-width:min(28rem,100%);height:auto;border-radius:12px;border:1px solid var(--border)}
.files{display:flex;flex-wrap:wrap;justify-content:inherit;gap:6px;margin-top:8px}
.file{display:inline-flex;align-items:center;gap:6px;max-width:100%;font-size:13px;background:var(--card);border:1px solid var(--border);border-radius:8px;padding:4px 10px;color:inherit;text-decoration:none;overflow-wrap:anywhere}
.file .size{color:var(--muted-fg);font-size:12px}
footer{margin-top:40px;padding-top:16px;border-top:1px solid var(--border);font-size:12px;color:var(--muted-fg)}
.empty{color:var(--muted-fg);font-size:14px}
.meta.live{color:var(--fg);font-weight:600}
.shared{margin-bottom:24px}
.shared .files{justify-content:flex-start}
a.back{display:inline-block;font-size:12px;color:var(--muted-fg);text-decoration:underline;text-underline-offset:2px;margin-bottom:8px}
.follow{position:fixed;left:0;right:0;bottom:16px;display:flex;flex-direction:column;align-items:center;gap:8px;padding:0 16px;pointer-events:none}
.follow .pill{pointer-events:auto;font:600 13px/1 Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--bg);background:var(--primary);border:0;border-radius:999px;padding:9px 14px;box-shadow:var(--shadow);cursor:pointer;opacity:0;visibility:hidden;transform:translateY(8px);transition:opacity .12s ease-in,transform .12s ease-in,visibility 0s linear .12s}
.follow .pill.on{opacity:1;visibility:visible;transform:none;transition:opacity .18s cubic-bezier(.22,1,.36,1),transform .18s cubic-bezier(.22,1,.36,1)}
.follow .pill:focus-visible{outline:2px solid var(--fg);outline-offset:2px}
.follow .note{pointer-events:auto;margin:0;max-width:min(36rem,100%);font-size:13px;color:var(--fg);background:var(--card);border:1px solid var(--border);border-radius:12px;padding:8px 14px;box-shadow:var(--shadow);text-align:center}
@media (prefers-reduced-motion:reduce){.follow .pill,.follow .pill.on{transition:none;transform:none}}
`.trim();

/** The CSP source that allows exactly this stylesheet. */
export const READONLY_PAGE_STYLE_HASH = `'sha256-${createHash("sha256").update(READONLY_PAGE_CSS).digest("base64")}'`;
