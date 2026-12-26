import { classifyMarkdownLink } from "./resolveMarkdownLink";

/**
 * An HTML file's tab draws the page in a sandboxed srcdoc frame, which takes over Arc's own content security policy:
 * scripts load from Arc's origin (the page's own files do, through signed links) and nothing written into the page or
 * served from elsewhere runs. The browser refuses those silently, so the tab says it (FilePreviewPane).
 */

const SCRIPT_TYPES = new Set(["", "module", "text/javascript", "application/javascript"]);

function isFromAnotherSite(src: string): boolean {
  if (classifyMarkdownLink("", src)?.kind !== "external") return false;
  try {
    return new URL(src, window.location.href).origin !== window.location.origin;
  } catch {
    return true;
  }
}

/** Whether the page has a script the file tab does not run: one in the page's text, an `onclick`, or another site's. */
export function hasBlockedScripts(html: string): boolean {
  // Most pages without a script are told apart without parsing them.
  if (!/<script|\son[a-z]+\s*=/i.test(html)) return false;
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const script of Array.from(doc.querySelectorAll("script"))) {
    if (!SCRIPT_TYPES.has((script.getAttribute("type") ?? "").trim().toLowerCase())) continue;
    const src = script.getAttribute("src");
    if (src === null ? Boolean(script.textContent?.trim()) : isFromAnotherSite(src)) return true;
  }
  return Array.from(doc.querySelectorAll("*")).some((element) => element.getAttributeNames().some((name) => /^on[a-z]+$/.test(name)));
}
