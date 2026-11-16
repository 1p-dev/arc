/**
 * Hidden fixed probes for reading what a CSS length comes to in pixels on this screen: a viewport unit, or a token
 * such as the top safe-area one. The Viewport card on Development Testing prints them (lib/viewport-facts.ts) and the
 * phone's frame sizes itself from them (mobile/frame-height.ts), so the two read the phone the same way.
 *
 * A probe is styled one property at a time through the CSSOM, never a style attribute, so a strict CSP cannot block it.
 */

/** Runs `read` against a hidden, fixed, zero-width box at the top left of the screen, then removes it. */
export function withProbe<T>(doc: Document, styles: Record<string, string>, read: (probe: HTMLElement) => T): T {
  const probe = doc.createElement("div");
  probe.setAttribute("aria-hidden", "true");
  const base: Record<string, string> = { position: "fixed", visibility: "hidden", "pointer-events": "none", top: "0", left: "0", width: "0" };
  for (const [name, value] of Object.entries({ ...base, ...styles })) probe.style.setProperty(name, value);
  doc.body.appendChild(probe);
  try {
    return read(probe);
  } finally {
    probe.remove();
  }
}

/** `100<unit>` in pixels, or null where the browser does not know the unit. */
export function unitHeight(doc: Document, unit: string): number | null {
  return withProbe(doc, {}, (probe) => {
    probe.style.setProperty("height", `100${unit}`);
    if (!probe.style.getPropertyValue("height")) return null;
    return probe.getBoundingClientRect().height;
  });
}
