import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ copyText: vi.fn() }));
vi.mock("@/lib/copy-text", () => ({ copyText: mocks.copyText }));

import { ViewportFactsCard } from "@/components/settings/ViewportFactsCard";
import { STATUS_BAR_STYLE_META } from "@/lib/status-bar-style";
import { readViewportFacts } from "@/lib/viewport-facts";
import { formatViewportFacts } from "@/lib/viewport-facts-text";

/** The tag as ui/index.html serves it. */
function serveTag(content: string | null) {
  document.head.querySelector(`meta[name="${STATUS_BAR_STYLE_META}"]`)?.remove();
  if (content === null) return;
  const meta = document.createElement("meta");
  meta.setAttribute("name", STATUS_BAR_STYLE_META);
  meta.setAttribute("content", content);
  document.head.appendChild(meta);
}

/** Frank's iPhone in the installed app: 430 by 932, a 59px top inset and a 34px bottom inset. */
function stubInstalledIphone() {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(display-mode: standalone)",
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  Object.defineProperty(window.navigator, "standalone", { configurable: true, value: true });
  vi.spyOn(window, "getComputedStyle").mockImplementation(
    () => ({ paddingTop: "59px", paddingRight: "0px", paddingBottom: "34px", paddingLeft: "0px" }) as CSSStyleDeclaration,
  );
  const boxes: Record<string, [number, number]> = { root: [0, 932], shell: [59, 932], "main-content": [99, 868] };
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const [top, bottom] = boxes[this.id || (this as HTMLElement).dataset?.box || ""] ?? [0, 0];
    return { top, bottom, height: bottom - top, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  });
}

beforeEach(() => serveTag("default"));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window.navigator, "standalone");
  mocks.copyText.mockReset();
});

describe("the viewport facts", () => {
  it("reads the insets, the display mode and the shell's boxes the phone reports", () => {
    stubInstalledIphone();
    const page = document.createElement("div");
    page.innerHTML = '<div id="root"><div data-box="shell"><div><main id="main-content"></main></div></div></div>';
    document.body.appendChild(page);
    const before = document.body.children.length;
    const facts = readViewportFacts();
    // The probes it measures with leave nothing behind.
    expect(document.body.children).toHaveLength(before);
    page.remove();
    expect(facts.insets).toEqual({ top: 59, right: 0, bottom: 34, left: 0 });
    expect(facts.displayMode).toBe("standalone");
    expect(facts.navigatorStandalone).toBe(true);
    expect(facts.statusBarStyle).toBe("default");
    expect(facts.root).toEqual({ top: 0, bottom: 932, height: 932 });
    // The shell is the outermost box under #root that holds <main>, whatever lies between.
    expect(facts.shell).toEqual({ top: 59, bottom: 932, height: 873 });
    expect(facts.main).toEqual({ top: 99, bottom: 868, height: 769 });
    expect(facts.bottomBar).toBeNull();
  });

  it("copies every fact as one text, saying where a box is missing", () => {
    stubInstalledIphone();
    const text = formatViewportFacts(readViewportFacts());
    expect(text).toMatch(/^Viewport facts, \d{4}-/);
    expect(text).toContain("Display mode: standalone");
    expect(text).toContain("Status-bar style tag: default");
    expect(text).toContain("Top: 59");
    expect(text).toContain("Bottom: 34");
    expect(text).toContain("The bottom bar: not on this page");
  });
});

describe("the Viewport card", () => {
  // No page can read the clock's colour, so the card says how to look, beside the two settings that might pick it.
  it("shows the app's theme and the phone's setting, and the steps to see which picks the clock", () => {
    render(<ViewportFactsCard />);
    expect(screen.getByText("App theme")).toBeInTheDocument();
    expect(screen.getByText("Phone's light or dark setting")).toBeInTheDocument();
    const check = screen.getByRole("region", { name: "The clock on an iPhone" });
    expect(check).toHaveTextContent("Add to Home Screen");
    expect(check).toHaveTextContent("Set the phone to dark");
    // The style is decided, so the card no longer switches it.
    expect(screen.queryByRole("radio")).toBeNull();
  });

  it("copies the facts it shows, and marks the edges for a screenshot", () => {
    render(<ViewportFactsCard />);
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(mocks.copyText).toHaveBeenCalledWith(expect.stringContaining("Status-bar style tag: default"), "Viewport facts");
    expect(document.querySelector("[data-viewport-edge-marks]")).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: "Mark the edges" }));
    expect(document.querySelector("[data-viewport-edge-marks]")).not.toBeNull();
  });
});
