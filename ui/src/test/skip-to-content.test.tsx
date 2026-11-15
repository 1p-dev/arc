import { cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { MAIN_CONTENT_ID, SkipToContent } from "@/components/shell/SkipToContent";

/**
 * "Skip to content" (WCAG 2.4.1): the sidebar's whole chat list came before
 * <main> with no way past it. The link is the shell's first tab stop, hidden
 * until focused; it takes focus to the composer's field on a chat page and to
 * <main> everywhere else.
 */

afterEach(cleanup);

const TABBABLE = "a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";

function Shell({ composer = false, disabled = false }: { composer?: boolean; disabled?: boolean }) {
  return (
    <div>
      <SkipToContent />
      <aside>
        <a href="/chat/one">First chat</a>
        <a href="/chat/two">Second chat</a>
      </aside>
      <main id={MAIN_CONTENT_ID}>
        <button type="button">Page control</button>
        {composer ? (
          <div className="composer-root">
            <textarea aria-label="Message" disabled={disabled} />
          </div>
        ) : null}
      </main>
    </div>
  );
}

describe("Skip to content", () => {
  it("is the first stop in the tab order, hidden until it has focus", () => {
    render(<Shell />);
    const link = screen.getByRole("link", { name: "Skip to content" });
    expect(document.querySelector(TABBABLE)).toBe(link);
    expect(link).toHaveAttribute("href", `#${MAIN_CONTENT_ID}`);
    expect(link.className).toMatch(/(^|\s)sr-only(\s|$)/);
    expect(link.className).toContain("focus:not-sr-only");
    // Drawn on the floating row's opaque surface when shown (ruling 4).
    expect(link.className).toContain("shell-float");
  });

  it("takes focus to <main> on a page without a composer, which holds a tabindex only while focused", () => {
    render(<Shell />);
    const link = screen.getByRole("link", { name: "Skip to content" });
    const main = screen.getByRole("main");
    expect(main).not.toHaveAttribute("tabindex");

    link.focus();
    const click = createEvent.click(link);
    fireEvent(link, click);
    // Focus moves by hand; the fragment would add a history entry to the route.
    expect(click.defaultPrevented).toBe(true);
    expect(main).toHaveFocus();
    expect(main).toHaveAttribute("tabindex", "-1");

    screen.getByRole("button", { name: "Page control" }).focus();
    expect(main).not.toHaveAttribute("tabindex");
  });

  it("takes focus to the composer's field on a chat page", () => {
    render(<Shell composer />);
    fireEvent.click(screen.getByRole("link", { name: "Skip to content" }));
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
  });

  it("falls back to <main> while the composer cannot take input", () => {
    render(<Shell composer disabled />);
    fireEvent.click(screen.getByRole("link", { name: "Skip to content" }));
    expect(screen.getByRole("main")).toHaveFocus();
  });

  it("is mounted first in each shell, ahead of the sidebar and the phone's top row, and <main> carries its target", () => {
    const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");
    const layout = read("src/components/Layout.tsx");
    // <main> is the page both shells share, defined once above them.
    expect(layout).toMatch(/<main\n[\s\S]{0,400}?id=\{MAIN_CONTENT_ID\}/);
    // The desktop's shell: first, ahead of the safe-mode banner, the menus, the corner and the page.
    const desktop = layout.slice(layout.indexOf("data-desktop-shell"));
    const skip = desktop.indexOf("<SkipToContent />");
    expect(skip).toBeGreaterThan(-1);
    for (const later of ["<SafeModeBanner />", "<AdminSidebar />", "<Sidebar />", "<ShellCorner", "{main}"]) {
      expect(desktop.indexOf(later), later).toBeGreaterThan(skip);
    }
    // The phone's: it leads the banner, which the frame draws ahead of the top row (the Menu's icon) and the page.
    const phone = layout.slice(layout.indexOf("if (isMobile) {"), layout.indexOf("data-desktop-shell"));
    expect(phone.indexOf("<SkipToContent />")).toBeGreaterThan(-1);
    expect(phone.indexOf("<SkipToContent />")).toBeLessThan(phone.indexOf("<SafeModeBanner />"));
    const frame = read("src/mobile/PhoneFrame.tsx");
    expect(frame.indexOf("{banner}")).toBeLessThan(frame.indexOf("{topRow}"));
    expect(frame.indexOf("{banner}")).toBeLessThan(frame.indexOf("{children}"));
  });
});
