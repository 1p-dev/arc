/**
 * An HTML file's preview is a sandboxed srcdoc frame, and a srcdoc document resolves its links against the page that
 * holds it. So `<a href="#footer">` pointed at Player One's own chat address, the frame tried to load Player One,
 * and Player One refuses to be framed: "refused to connect" (operator, 2026-11-08). Neither usual fix is open: the
 * frame inherits Player One's content security policy, which forbids inline scripts (no click handler) and `<base>`.
 *
 * `about:srcdoc` is the frame's own address, so `about:srcdoc#footer` is a jump within the page the browser makes in
 * place. Only links that start with `#` are touched; the file itself is unchanged, and a page with none goes out
 * exactly as written.
 */

const FRAME_ADDRESS = "about:srcdoc";

export function pointInPageLinksAtFrame(html: string): string {
  if (typeof DOMParser === "undefined") return html;
  const doc = new DOMParser().parseFromString(html, "text/html");
  let changed = false;
  for (const link of Array.from(doc.querySelectorAll("a[href], area[href]"))) {
    const href = link.getAttribute("href")?.trim() ?? "";
    if (!href.startsWith("#")) continue;
    link.setAttribute("href", `${FRAME_ADDRESS}${href}`);
    changed = true;
  }
  if (!changed) return html;
  const doctype = /^\s*<!doctype/i.test(html) ? "<!DOCTYPE html>\n" : "";
  return `${doctype}${doc.documentElement.outerHTML}`;
}
