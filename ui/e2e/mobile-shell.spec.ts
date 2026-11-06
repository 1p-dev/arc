import { expect, test, type Page } from "@playwright/test";
import { SHELL_SIGN_IN_AVAILABLE, SHELL_SIGN_IN_SKIP_REASON, signInToShell, topbarHeightToken } from "./shell-sign-in";

// Mobile smoke. Mirrors app-shell.spec.ts but runs at 430x932 (iPhone 14 Pro
// Max). The goal: catch the patterns we keep hand-fixing -- elements
// overflowing the right edge of the viewport, the shell's chrome going
// missing, console errors on boot. The sign-in checks need no runtime; the one
// that looks at the signed-in shell signs in and is skipped without PLAYER_ONE_USER
// and PLAYER_ONE_PASS.

const MOBILE = { project: "mobile" } as const;

/**
 * Walk every element in the document and return any whose bounding box
 * extends past the right edge of the viewport. Filters out:
 *  - hidden elements (display:none, visibility:hidden, zero-area boxes)
 *  - elements positioned outside the viewport on purpose (off-screen
 *    sheets, hidden mobile menus, sticky overlays parked off-canvas)
 *
 * Returns at most 20 candidates so a viral overflow doesn't dump
 * thousands of nodes into the test output.
 */
async function findHorizontalOverflow(page: Page) {
  return await page.evaluate(() => {
    const viewportWidth = window.innerWidth;
    const violations: Array<{ tag: string; id: string; className: string; right: number }> = [];
    const all = document.querySelectorAll("*");
    for (const el of Array.from(all)) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (rect.right <= viewportWidth + 1) continue;
      if (rect.left < 0 || rect.left > viewportWidth) continue;
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") continue;
      // Off-canvas drawers/sheets often live at transform:translateX(-100%)
      // before they're opened. Skip those — their bounding box still
      // reports normal coords but they're not visible.
      if (style.transform && style.transform !== "none" && style.transform.includes("matrix")) {
        const m = style.transform.match(/matrix.*\(([^)]+)\)/);
        if (m) {
          const parts = m[1].split(",").map((s) => parseFloat(s.trim()));
          const tx = parts.length === 6 ? parts[4] : parts[12];
          if (Math.abs(tx) > viewportWidth * 0.5) continue;
        }
      }
      violations.push({
        tag: el.tagName.toLowerCase(),
        id: el.id || "",
        className: typeof el.className === "string" ? el.className.slice(0, 120) : "",
        right: Math.round(rect.right),
      });
      if (violations.length >= 20) break;
    }
    return { viewportWidth, violations };
  });
}

test.describe("mobile shell", () => {
  test.use(MOBILE);

  test("Connect screen fits the viewport with no horizontal overflow", async ({ page }) => {
    const consoleErrors: string[] = [];
    page.on("pageerror", (err) => consoleErrors.push(String(err)));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto("/");

    // Wait for the React app to commit at least one paint before we
    // start measuring. The sign-in heading is reliable: "Connect to runtime"
    // without an instance, "Sign in" with one (ui/.env's VITE_SIDECAR_URL).
    const heading = page.getByRole("heading", { name: /Connect to runtime|Sign in/i });
    await expect(heading).toBeVisible({ timeout: 15_000 });

    // The heading must fit horizontally — no clipping on phones.
    const headingBox = await heading.boundingBox();
    expect(headingBox, "heading has a bounding box").not.toBeNull();
    expect(headingBox!.x).toBeGreaterThanOrEqual(0);
    expect(headingBox!.x + headingBox!.width).toBeLessThanOrEqual(431);

    // No element extends past the right edge of the 430px viewport.
    const overflow = await findHorizontalOverflow(page);
    expect(
      overflow.violations,
      `Found ${overflow.violations.length} elements past the ${overflow.viewportWidth}px viewport right edge`,
    ).toEqual([]);

    // Initial-load console must stay clean. We accept three classes of
    // noise that are environmental, not app bugs:
    //   - WebSocket connect failures (no real runtime in this test)
    //   - Service-worker registration over self-signed HTTPS (Vite dev
    //     cert is self-signed, the SW registration fails with
    //     SecurityError — production has a real cert)
    //   - SSL certificate-fetch errors from the same root cause
    const noise = /WebSocket|ws:\/\/|wss:\/\/|ServiceWorker|SSL certificate/i;
    expect(consoleErrors.filter((e) => !noise.test(e))).toEqual([]);
  });

  test("Connect form inputs are reachable inside the viewport", async ({ page }) => {
    await page.goto("/");
    // "Connect to runtime" takes a socket URL and a token; "Sign in" (the dev
    // server pointed at an instance) a username and a password.
    const heading = page.getByRole("heading", { name: /Connect to runtime|Sign in/i });
    await expect(heading).toBeVisible({ timeout: 15_000 });
    const direct = /Connect to runtime/i.test((await heading.textContent()) ?? "");
    const first = direct ? page.getByPlaceholder(/wss:\/\//) : page.getByPlaceholder(/Enter your username/i);
    const second = direct ? page.getByPlaceholder(/Runtime auth token/i) : page.getByPlaceholder(/Enter your password/i);

    await expect(first).toBeVisible();
    await expect(second).toBeVisible();

    // Both inputs land inside the viewport (not pushed off the right).
    for (const input of [first, second]) {
      const box = await input.boundingBox();
      expect(box, "input has a bounding box").not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(430 + 1);
    }
  });

  // A phone has the desktop's design (private-repo/1p/plans/ui-shell/, B1 as overturned,
  // Phase 3b): no top bar, the one sidebar icon floating at the top left as
  // the drawer's trigger, the status corner floating at the top right on the
  // same row, 10px down and 12px in, and the page starting below that row.
  test("has no top bar once signed in: the sidebar icon and the corner float on one row", async ({ page }) => {
    test.skip(!SHELL_SIGN_IN_AVAILABLE, SHELL_SIGN_IN_SKIP_REASON);
    test.slow(); // the sign-in and the runtime's first connect take a while
    await signInToShell(page);

    const toggle = page.locator("[data-sidebar-toggle]");
    const corner = page.locator("[data-shell-corner-root]");
    await expect(toggle).toBeVisible({ timeout: 30_000 });
    await expect(corner).toBeVisible();
    await expect(page.locator("header")).toHaveCount(0);
    expect(await topbarHeightToken(page)).toBe("");
    // The floating pill is the new-chat page's on wide screens only (B6).
    await expect(page.locator("[data-shell-search]")).toBeHidden();

    const column = await page.locator("[data-shell-page-column]").boundingBox();
    const icon = await toggle.boundingBox();
    const status = await corner.boundingBox();
    expect(column && icon && status, "the column, the icon and the corner have boxes").toBeTruthy();
    // The icon: 32px, 12px in, 10px down.
    expect(Math.round(icon!.width)).toBe(32);
    expect(Math.round(icon!.height)).toBe(32);
    expect(Math.round(icon!.x - column!.x)).toBe(12);
    expect(Math.round(icon!.y - column!.y)).toBe(10);
    // The corner: 12px in from the right edge, on the icon's row.
    expect(Math.round(column!.x + column!.width - (status!.x + status!.width))).toBe(12);
    expect(Math.abs(status!.y + status!.height / 2 - (icon!.y + icon!.height / 2))).toBeLessThanOrEqual(1);
    // Nothing of the page is laid out under the row: the page starts below it.
    const main = await page.locator("main[data-sidebar-page-surface]").boundingBox();
    expect(main!.y).toBeGreaterThanOrEqual(icon!.y + icon!.height);

    // The icon is the drawer's trigger, with the bar's Menu contract.
    await expect(toggle).toHaveAttribute("aria-label", "Menu");
    await expect(toggle).toHaveAttribute("aria-haspopup", "dialog");
    await expect(toggle).toHaveAttribute("aria-controls", "mobile-navigation-drawer");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    const drawer = page.getByRole("dialog", { name: "Navigation menu" });
    await expect(drawer).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(toggle).toBeFocused();

    const overflow = await findHorizontalOverflow(page);
    expect(
      overflow.violations,
      `Found ${overflow.violations.length} elements past the ${overflow.viewportWidth}px viewport right edge`,
    ).toEqual([]);
  });
});
