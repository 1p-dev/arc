// What covers a control: the page's own hit test, asked in the page.
//
// Before the goal loop presses a control it chose, it asks whether something else sits on top of the
// control's centre (a consent banner, a pop-up, a sign-in layer). If so, the covering element is tagged and
// its own controls are what the loop offers to get past it (browser/goal/cover.ts). Nothing here reads words:
// a banner that does not cover the control is never touched, and a banner in a frame is still found,
// because the hit test sees the frame's element on top.
//
// The probe closes over nothing: Playwright sends it to the page as source text. Its twin in the benchmark
// is scripts/probes/browser-goal/cover.mjs (findCover); keep the two in step.

/** The attribute that tags the covering element while its snapshot is taken. */
export const COVER_ATTRIBUTE = "data-goal-cover";

export type CoverProbeResult = { dialog: boolean } | false;

/**
 * Asked of the chosen control's element. False when it is reachable (or has no size). Otherwise the covering
 * element is the outermost fixed or sticky ancestor of what is on top (or the dialog among them), tagged with
 * `attribute`; `dialog` is whether that element marks itself a dialog.
 */
export function coverProbeInPage(element: Element, attribute: string): CoverProbeResult {
  document.querySelectorAll(`[${attribute}]`).forEach((node) => node.removeAttribute(attribute));
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) {
    return false;
  }
  const x = Math.min(Math.max(rect.left + rect.width / 2, 0), innerWidth - 1);
  const y = Math.min(Math.max(rect.top + rect.height / 2, 0), innerHeight - 1);
  // A control inside a shadow root is hit-tested in its own root, and "contains" crosses shadow
  // boundaries by walking to the host.
  const scope = element.getRootNode() as Document | ShadowRoot;
  const top = (typeof scope.elementFromPoint === "function" ? scope : document).elementFromPoint(x, y);
  const within = (outer: Element, inner: Element | null): boolean => {
    for (let node: Node | null = inner; node; node = node.parentNode ?? (node as ShadowRoot).host ?? null) {
      if (node === outer) {
        return true;
      }
    }
    return false;
  };
  if (!top || within(element, top) || within(top, element)) {
    return false;
  }
  let root: Element = top;
  for (let node: Element | null = top; node && node !== document.body; node = node.parentElement) {
    const position = getComputedStyle(node).position;
    if (
      position === "fixed" ||
      position === "sticky" ||
      node.getAttribute("role") === "dialog" ||
      node.getAttribute("aria-modal") === "true"
    ) {
      root = node;
    }
  }
  root.setAttribute(attribute, "1");
  const dialog =
    root.getAttribute("role") === "dialog" || root.getAttribute("aria-modal") === "true" || root.tagName === "DIALOG";
  return { dialog };
}
