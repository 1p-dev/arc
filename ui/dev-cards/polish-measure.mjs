// polish-measure (cards-polish lane, planning/ui-cards/lanes/polish.md): run in the page on a card's mount (or any root). Lists each drawn part in order with
// its view, variant, type (size, weight, line height, letter-spacing, colour), its box and the gap to the part
// before it in the same column, so a card's rhythm and type scale can be compared with the demo's in numbers.
export function measureCard(root) {
  const r = (el) => { const b = el.getBoundingClientRect(); return { x: Math.round(b.x * 10) / 10, y: Math.round(b.y * 10) / 10, w: Math.round(b.width * 10) / 10, h: Math.round(b.height * 10) / 10 }; };
  const type = (el) => { const s = getComputedStyle(el); return { size: s.fontSize, weight: s.fontWeight, lh: s.lineHeight, ls: s.letterSpacing, color: s.color, tt: s.textTransform }; };
  const parts = [];
  const views = root.querySelectorAll("[data-view]");
  for (const el of views) {
    const view = el.getAttribute("data-view");
    const s = getComputedStyle(el);
    const p = { view, variant: el.getAttribute("data-variant") ?? undefined, tone: el.getAttribute("data-tone") ?? undefined, tier: el.getAttribute("data-tier") ?? undefined, text: (el.innerText || "").trim().slice(0, 40), box: r(el) };
    if (view === "Text" || view === "Link" || view === "Badge") p.type = type(el);
    if (view === "Badge" || view === "Link") p.paint = { bg: s.backgroundColor, backing: s.getPropertyValue("--uc-backing"), radius: s.borderRadius, height: s.height, padding: s.padding, shadow: s.boxShadow };
    if (view === "Card") p.paint = { padding: s.padding, radius: s.borderRadius, shadow: s.boxShadow, bg: s.backgroundColor };
    if (view === "Column" || view === "Row") p.gap = s.gap;
    if (view === "Image") { const box = el.querySelector(".uc-img-box"); const img = el.querySelector("img"); p.img = box ? { ...r(box), radius: getComputedStyle(box).borderRadius, ratio: getComputedStyle(box).aspectRatio, fit: img ? getComputedStyle(img).objectFit : null, natural: img ? `${img.naturalWidth}x${img.naturalHeight}` : null } : null; }
    if (view === "FactList") { const dt = el.querySelector("dt"); const dd = el.querySelector("dd"); const dl = el.querySelector("dl"); p.facts = { cols: dl ? getComputedStyle(dl).gridTemplateColumns : null, gap: dl ? getComputedStyle(dl).gap : null, dt: dt ? type(dt) : null, dd: dd ? type(dd) : null }; }
    if (view === "Divider") p.paint = { bg: s.backgroundColor, margin: s.margin };
    parts.push(p);
  }
  // The gap between consecutive children of each Column
  const gaps = [];
  for (const col of root.querySelectorAll('[data-view="Column"]')) {
    const kids = [...col.children].filter((k) => k.getBoundingClientRect().height > 0);
    for (let i = 1; i < kids.length; i++) {
      const a = kids[i - 1].getBoundingClientRect(), b = kids[i].getBoundingClientRect();
      gaps.push({ from: `${kids[i - 1].getAttribute("data-view")}${kids[i - 1].getAttribute("data-variant") ? ":" + kids[i - 1].getAttribute("data-variant") : ""}`, to: `${kids[i].getAttribute("data-view")}${kids[i].getAttribute("data-variant") ? ":" + kids[i].getAttribute("data-variant") : ""}`, px: Math.round((b.top - a.bottom) * 10) / 10 });
    }
  }
  return { root: r(root), parts, gaps };
}
