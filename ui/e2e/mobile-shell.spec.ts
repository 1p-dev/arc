import { expect, test, type Page } from "@playwright/test";

// Gateway-agnostic mobile smoke. Mirrors app-shell.spec.ts but runs at
// 430x932 (iPhone 14 Pro Max). The goal: catch the patterns we keep
// hand-fixing -- elements overflowing the right edge of the viewport,
// the topbar logo disappearing, console errors on boot.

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
    // start measuring. The Connect-to-Gateway heading is reliable.
    await expect(page.getByRole("heading", { name: /Connect to gateway/i })).toBeVisible({ timeout: 15_000 });

    // The heading must fit horizontally — no clipping on phones.
    const headingBox = await page.getByRole("heading", { name: /Connect to gateway/i }).boundingBox();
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
    //   - WebSocket connect failures (no real gateway in this test)
    //   - Service-worker registration over self-signed HTTPS (Vite dev
    //     cert is self-signed, the SW registration fails with
    //     SecurityError — production has a real cert)
    //   - SSL certificate-fetch errors from the same root cause
    const noise = /WebSocket|ws:\/\/|wss:\/\/|ServiceWorker|SSL certificate/i;
    expect(consoleErrors.filter((e) => !noise.test(e))).toEqual([]);
  });

  test("Connect form inputs are reachable inside the viewport", async ({ page }) => {
    await page.goto("/");
    const urlInput = page.getByPlaceholder(/wss:\/\//);
    const tokenInput = page.getByPlaceholder(/Gateway auth token/i);

    await expect(urlInput).toBeVisible({ timeout: 15_000 });
    await expect(tokenInput).toBeVisible();

    // Both inputs land inside the viewport (not pushed off the right).
    for (const input of [urlInput, tokenInput]) {
      const box = await input.boundingBox();
      expect(box, "input has a bounding box").not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(430 + 1);
    }
  });
});
