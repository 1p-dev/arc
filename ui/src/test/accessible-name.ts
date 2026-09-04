/**
 * The accessible name of an element, read off a role sweep the caller has already paid
 * for.
 *
 * `getByRole(role, { name })` recomputes, on every call, the accessible name of every
 * element in the document that matches the role. Measured on an idle box in this suite:
 * 120 ms a call against eleven links in the resources popover, and 1.3-2.2 s a call
 * against twenty-one options in the project picker. Tests that ask six or twelve times
 * spend their whole budget there, and a four-vCPU runner under load then walks them past
 * vitest's default timeout -- which is the whole of the system-resources-chip and
 * project-selector rows in the v0.3.186 battery.
 *
 * `dom-accessibility-api` joins element boundaries with a space where `textContent` runs
 * them together; walking the text nodes reproduces its answer for nothing measurable.
 * It is NOT the full algorithm: it ignores `aria-label`, `aria-labelledby` and `alt`, so
 * use it on elements whose name comes from their own text, and keep one real
 * `getByRole(..., { name })` somewhere cheap so the two cannot silently diverge.
 */
export function accessibleText(el: Element): string {
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent?.trim();
      if (text) parts.push(text);
      return;
    }
    node.childNodes.forEach(walk);
  };
  walk(el);
  return parts.join(" ");
}
