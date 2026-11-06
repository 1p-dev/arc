import { expect, test } from "@playwright/test";
import { SHELL_SIGN_IN_AVAILABLE, SHELL_SIGN_IN_SKIP_REASON, signInToShell, topbarHeightToken } from "./shell-sign-in";

// Smoke test that doesn't depend on a live runtime. Verifies the React app
// boots, the brand mark renders, and the sign-in screen is interactive. The
// dev server shows one of two forms: "Connect to runtime" (a socket URL and a
// token, when nothing points it at an instance) or "Sign in" (a username and
// a password, when ui/.env sets VITE_SIDECAR_URL). Neither needs a runtime.
// This is the baseline -- if this breaks, none of the composer or chat tests
// have any chance of passing either.

// Environmental console noise that's not an app bug: WebSocket connect
// failures (no real runtime here) and the service-worker SSL warning from
// Vite's self-signed dev cert.
const NOISE = /WebSocket|ws:\/\/|wss:\/\/|ServiceWorker|SSL certificate/i;

test("app shell renders without a configured gateway", async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on("pageerror", (err) => consoleErrors.push(String(err)));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  await page.goto("/");

  // Brand mark
  await expect(page.getByRole("img", { name: /player-one/i }).first()).toBeVisible({ timeout: 15_000 });

  // The sign-in form -- shown when there's no saved auth.
  const heading = page.getByRole("heading", { name: /Connect to runtime|Sign in/i });
  await expect(heading).toBeVisible();
  const direct = /Connect to runtime/i.test((await heading.textContent()) ?? "");
  const first = direct ? page.getByPlaceholder(/wss:\/\//) : page.getByPlaceholder(/Enter your username/i);
  const second = direct ? page.getByPlaceholder(/Runtime auth token/i) : page.getByPlaceholder(/Enter your password/i);
  await expect(first).toBeVisible();
  await expect(second).toBeVisible();

  // The submit button starts disabled (empty inputs).
  const submit = page.getByRole("button", { name: direct ? /Connect/i : /Sign in/i });
  await expect(submit).toBeDisabled();

  // Filling both fields enables it.
  await first.fill(direct ? "wss://example.test/ws" : "someone");
  await second.fill("test-token");
  await expect(submit).toBeEnabled();

  // No unhandled errors on initial load.
  expect(consoleErrors.filter((e) => !NOISE.test(e))).toEqual([]);
});

// The desktop shell has no top bar (private-repo/1p/plans/ui-shell/, B1 as overturned, B20):
// its jobs float over the page column as the status corner at the top right and
// the search pill in the centre. The phone has the same design
// (mobile-shell.spec.ts).
test.describe("the desktop shell", () => {
  test("shows no top bar before sign-in", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("heading", { name: /Connect to runtime|Sign in/i })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator("header")).toHaveCount(0);
  });

  test("floats the corner and the search pill over the page, with no bar", async ({ page }) => {
    test.skip(!SHELL_SIGN_IN_AVAILABLE, SHELL_SIGN_IN_SKIP_REASON);
    test.slow(); // the sign-in and the runtime's first connect take a while
    await signInToShell(page);

    await expect(page.locator("header")).toHaveCount(0);
    // The token went with the bar (private-repo/1p/plans/ui-shell/, B1 as overturned).
    expect(await topbarHeightToken(page)).toBe("");

    const column = page.locator("[data-shell-page-column]");
    const corner = page.locator("[data-shell-corner-root]");
    const pill = page.locator("[data-shell-search]");
    await expect(corner).toBeVisible({ timeout: 30_000 });
    await expect(pill).toBeVisible();

    const columnBox = await column.boundingBox();
    const cornerBox = await corner.boundingBox();
    const pillBox = await pill.boundingBox();
    expect(columnBox, "page column has a bounding box").not.toBeNull();
    expect(cornerBox, "corner has a bounding box").not.toBeNull();
    expect(pillBox, "pill has a bounding box").not.toBeNull();

    // Both sit in the column's top band where the bar was: the corner 10px
    // down and 12px in from the right (Layout's top-2.5 right-3), the pill
    // 8px down (top-2) and never under the corner.
    expect(Math.abs(cornerBox!.y - columnBox!.y - 10)).toBeLessThanOrEqual(1);
    expect(Math.abs(columnBox!.x + columnBox!.width - (cornerBox!.x + cornerBox!.width) - 12)).toBeLessThanOrEqual(1);
    expect(Math.abs(pillBox!.y - columnBox!.y - 8)).toBeLessThanOrEqual(1);
    expect(pillBox!.x + pillBox!.width).toBeLessThanOrEqual(cornerBox!.x);
    expect(cornerBox!.height).toBe(32);
  });
});
