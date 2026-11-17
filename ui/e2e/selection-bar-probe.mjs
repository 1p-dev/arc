/**
 * What a selection bar does to its page, for the selection-bar gallery's probe and its spec. Each function runs IN THE
 * PAGE (`page.evaluate(fn)`), so it reads nothing from this module and finds its parts by what they say, which is what
 * the operator sees: Trash's "Restore selection" button and the sidebar's "N selected" count.
 */

/**
 * Trash: where the list stands and how tall the page's sticky row is. Choosing a chat must change neither: the list
 * (its first checkbox) and the row above it stay where they were, at every width. `lines` is how many distinct
 * lines the row's own pieces (the title and the selection actions) are laid on, so a wrap shows even when the row's
 * minimum height hides it.
 */
export function trashListPosition() {
  const row = document.querySelector("[data-page-shell-sticky-header]");
  const first = document.querySelector('button[role="checkbox"]');
  const nameOf = (el) => (el.getAttribute("aria-label") || el.textContent || "").trim();
  const actions = [...(row?.querySelectorAll("button") ?? [])].filter((button) => /selection/.test(nameOf(button)));
  const pieces = row ? [...row.querySelectorAll("button, span")].filter((el) => {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && (el.tagName === "BUTTON" || el.children.length === 0);
  }) : [];
  const lines = new Set(pieces.map((el) => Math.round((el.getBoundingClientRect().top + el.getBoundingClientRect().bottom) / 2 / 8)));
  return {
    listTop: first ? Math.round(first.getBoundingClientRect().top) : null,
    rowHeight: row ? Math.round(row.getBoundingClientRect().height) : null,
    lines: lines.size,
    actions: actions.map((button) => nameOf(button)),
    // Every action sits inside the viewport and inside the row.
    actionsInRow: row
      ? actions.every((button) => {
        const box = button.getBoundingClientRect();
        const rowBox = row.getBoundingClientRect();
        return box.left >= rowBox.left - 1 && box.right <= rowBox.right + 1 && box.top >= rowBox.top - 1 && box.bottom <= rowBox.bottom + 1;
      })
      : false,
  };
}

/**
 * The sidebar's selection bar: its count as drawn, whether the count is cut (`clipped`: the text is wider than its box,
 * which is what an ellipsis is), whether the bar's own parts run past its edge (`overflow`), and the room the count has.
 * `null` when no selection is open.
 */
export function sidebarSelectionBar() {
  const count = [...document.querySelectorAll("[aria-live=polite]")].find((el) => /^\d+ selected$/.test((el.textContent || "").trim()));
  if (!count) return null;
  const bar = count.parentElement;
  const barBox = bar.getBoundingClientRect();
  const countBox = count.getBoundingClientRect();
  // The count is a range of text, so the text's own width is read from a range, not from the clipped box.
  const range = document.createRange();
  range.selectNodeContents(count);
  const textWidth = range.getBoundingClientRect().width;
  const parts = [...bar.children].filter((el) => el !== count);
  return {
    text: (count.textContent || "").trim(),
    countWidth: Math.round(countBox.width),
    textWidth: Math.round(textWidth),
    clipped: count.scrollWidth > count.clientWidth + 1 || textWidth > countBox.width + 1,
    ellipsis: getComputedStyle(count).textOverflow === "ellipsis",
    overflow: bar.scrollWidth > bar.clientWidth + 1 || parts.some((el) => el.getBoundingClientRect().right > barBox.right + 1),
    barWidth: Math.round(barBox.width),
    actions: parts.map((el) => (el.getAttribute("aria-label") || el.textContent || "").trim()),
  };
}
