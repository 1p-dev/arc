/**
 * What a page draws under the floating status corner, for the header-clearance gallery's probe and its spec. It runs
 * IN THE PAGE (`page.evaluate(hitsUnderCorner)`), so it reads nothing from this module.
 *
 * The corner is the search button and the bell at the page column's top right; the page's first header row runs under
 * it, so any control or run of text of the page's own that overlaps a corner button is covered by it. Returns the
 * number of corner buttons it found and one line per covered control or text.
 */
export function hitsUnderCorner() {
  const corner = [...document.querySelectorAll("[data-shell-corner-root] button")]
    .map((button) => button.getBoundingClientRect())
    .filter((rect) => rect.width > 0 && rect.height > 0);
  const column = document.querySelector("[data-shell-page-column]");
  if (!column || corner.length === 0) return { corner: corner.length, hits: [] };
  const inCorner = (node) => node.parentElement?.closest("[data-shell-corner-layer], [data-shell-search-layer]");
  const overlap = (rect) => corner.some((c) => (
    Math.min(rect.right, c.right) - Math.max(rect.left, c.left) > 1
    && Math.min(rect.bottom, c.bottom) - Math.max(rect.top, c.top) > 1
  ));
  const shown = (el) => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const hits = [];
  const interactive = "button, a[href], input, select, textarea, [role=tab], [role=button], [role=combobox], [role=switch]";
  for (const el of column.querySelectorAll(interactive)) {
    if (inCorner(el) || !shown(el)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0 && overlap(rect)) {
      hits.push(`${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 40)}"`);
    }
  }
  const walker = document.createTreeWalker(column, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent.trim() || inCorner(node) || !node.parentElement || !shown(node.parentElement)) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    if ([...range.getClientRects()].some((rect) => rect.width > 0 && overlap(rect))) {
      hits.push(`text "${node.textContent.trim().slice(0, 40)}"`);
    }
  }
  return { corner: corner.length, hits: [...new Set(hits)] };
}
