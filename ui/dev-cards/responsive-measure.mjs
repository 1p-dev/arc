/**
 * The responsive lane's measure, run in the page (gallery or live chat) on one card mount: what a phone makes of
 * the agent's layout components. Shared by gallery-responsive.shoot.mjs and the live script under
 * `.local/cards-shots/responsive/tools/`. Returns plain numbers, so a before and an after can be compared.
 *
 * - pictures: every medium or large feature picture in a Row with something else beside it: its box, and whether
 *   what follows it starts under it (stacked) or beside it, with the text column's width.
 * - facts: every FactList: its columns as drawn, and per pair the label's and the value's first-line bottoms (one
 *   baseline when equal), the value's left edge against the label column's right edge, the lines the value takes.
 * - thin: every text column narrower than 200 px that holds more than 40 characters (the "thin column").
 * - heads: every Row holding a heading and a Badge: the heading's width and lines, and whether the badge sits on the
 *   heading's line or under it.
 * - grids: every Grid: the column count and cell widths.
 */
export function measureMount(mount) {
  const r = (el) => {
    const b = el.getBoundingClientRect();
    return { x: Math.round(b.left), y: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height) };
  };
  const firstLine = (el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.textContent.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT) });
    const node = walker.nextNode();
    if (!node) return null;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()];
    return rects.length ? rects[0] : null;
  };
  const lines = (el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const tops = new Set();
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.textContent.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const rect of range.getClientRects()) if (rect.width > 0) tops.add(Math.round(rect.top));
    }
    return tops.size;
  };
  const text = (el) => (el.textContent ?? "").replace(/\s+/g, " ").trim();
  const mountRect = r(mount);

  const pictures = [...mount.querySelectorAll('.uc-row > .uc-figure:is([data-variant="mediumFeature"], [data-variant="largeFeature"])')]
    .filter((fig) => [...fig.parentElement.children].some((c) => !c.classList.contains("uc-figure")))
    .map((fig) => {
      const row = fig.parentElement;
      const f = r(fig);
      const next = [...row.children].find((c) => c !== fig && !c.classList.contains("uc-figure"));
      const n = next ? r(next) : null;
      return {
        row: r(row),
        figure: f,
        text: n,
        stacked: n ? n.y >= f.y + f.h - 1 : null,
        fullWidth: Math.abs(f.w - r(row).w) <= 1,
      };
    });

  const facts = [...mount.querySelectorAll(".uc-facts")].map((dl) => {
    const cs = getComputedStyle(dl);
    const dts = [...dl.querySelectorAll("dt")];
    const pairs = dts.map((dt) => {
      const dd = dt.nextElementSibling;
      const a = firstLine(dt);
      const b = dd ? firstLine(dd) : null;
      return {
        label: text(dt),
        value: dd ? text(dd) : "",
        labelBottom: a ? Math.round(a.bottom * 10) / 10 : null,
        valueBottom: b ? Math.round(b.bottom * 10) / 10 : null,
        baselineDelta: a && b ? Math.round((b.bottom - a.bottom) * 10) / 10 : null,
        labelRight: Math.round(dt.getBoundingClientRect().right),
        valueLeft: dd ? Math.round(dd.getBoundingClientRect().left) : null,
        valueWidth: dd ? Math.round(dd.getBoundingClientRect().width) : null,
        valueLines: dd ? lines(dd) : 0,
        labelLines: lines(dt),
      };
    });
    const tracks = cs.gridTemplateColumns.split(" ").filter(Boolean);
    return { width: r(dl).w, columns: tracks.length / 2, tracks: cs.gridTemplateColumns, pairs };
  });

  const thin = [...mount.querySelectorAll(".uc-column")]
    .filter((col) => {
      const b = col.getBoundingClientRect();
      return b.width > 0 && b.width < 200 && text(col).length > 40 && !col.closest(".uc-grid, .uc-rcard, .uc-choice");
    })
    .map((col) => ({ ...r(col), chars: text(col).length, lines: lines(col) }));

  const heads = [...mount.querySelectorAll(".uc-row")]
    .filter((row) => row.querySelector(':scope > .uc-text[data-variant^="h"]') && row.querySelector(":scope > .uc-badge"))
    .map((row) => {
      const h = row.querySelector(':scope > .uc-text[data-variant^="h"]');
      const badge = row.querySelector(":scope > .uc-badge");
      const hb = r(h);
      const bb = r(badge);
      return { row: r(row), heading: text(h).slice(0, 60), headingWidth: hb.w, headingLines: lines(h), badge: text(badge), badgeUnder: bb.y >= hb.y + hb.h - 2 };
    });

  const grids = [...mount.querySelectorAll(".uc-grid")].map((grid) => {
    const tracks = getComputedStyle(grid).gridTemplateColumns.split(" ").filter(Boolean);
    return { width: r(grid).w, columns: tracks.length, cells: tracks.map((t) => Math.round(parseFloat(t))) };
  });

  return { mount: mountRect, pictures, facts, thin, heads, grids };
}
