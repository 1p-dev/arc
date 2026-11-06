import type { Page } from "@playwright/test";

/**
 * The shell (Layout and everything in it: the sidebar icon, the floating
 * corner and the search pill) mounts only once the runtime is connected, so a spec
 * that looks at the shell's chrome has to sign in first. The dev server shows
 * the username and password form when ui/.env points it at an instance
 * (VITE_SIDECAR_URL); this fills it from PLAYER_ONE_USER and PLAYER_ONE_PASS and waits
 * for the shell. Without the two variables such a spec is skipped. The
 * "Connect to runtime" form shown without an instance takes a socket URL and
 * token instead and is not handled here.
 *
 * The instance answers the sign-in itself (the form calls VITE_SIDECAR_URL
 * directly), and it accepts the https dev server's origin: run these specs
 * with PLAYWRIGHT_BASE_URL=https://localhost:3248 (the config's
 * ignoreHTTPSErrors covers the dev certificate). From a plain-http server on
 * another port the sign-in comes back "Couldn't sign in", which this reports
 * as such instead of waiting for a shell that never mounts.
 */
export const SHELL_SIGN_IN_AVAILABLE = Boolean(process.env.PLAYER_ONE_USER && process.env.PLAYER_ONE_PASS);

export const SHELL_SIGN_IN_SKIP_REASON =
  "needs a signed-in instance: set PLAYER_ONE_USER and PLAYER_ONE_PASS (the shell mounts only once the runtime is connected)";

export async function signInToShell(page: Page): Promise<void> {
  const user = process.env.PLAYER_ONE_USER;
  const pass = process.env.PLAYER_ONE_PASS;
  if (!user || !pass) throw new Error("signInToShell needs PLAYER_ONE_USER and PLAYER_ONE_PASS");

  await page.goto("/");
  const password = page.getByPlaceholder(/Enter your password/i);
  await password.waitFor({ state: "visible", timeout: 15_000 });
  await page.getByPlaceholder(/Enter your username/i).fill(user);
  await password.fill(pass);
  await page.keyboard.press("Enter");

  // The page column is the shell's own element: it exists once Layout has
  // mounted, which is once the runtime has connected. A refused sign-in shows
  // its message instead.
  const column = page.locator("[data-shell-page-column]");
  const refused = page.getByText(/Couldn't sign in/i).first();
  await column.or(refused).first().waitFor({ state: "attached", timeout: 60_000 });
  if (await refused.isVisible().catch(() => false)) {
    throw new Error(
      `the instance refused the sign-in from ${page.url()}: use the https dev server (PLAYWRIGHT_BASE_URL=https://localhost:3248) or an origin the instance accepts`,
    );
  }

  // Anything that greets a fresh browser (release notes, a consent) sits over
  // the shell; close it so the chrome can be measured.
  for (let i = 0; i < 3; i += 1) {
    const close = page.getByRole("button", { name: /^(got it|close|dismiss|ok)$/i }).first();
    if (!(await close.isVisible({ timeout: 800 }).catch(() => false))) break;
    await close.click().catch(() => {});
  }
}

/** The computed `--topbar-height` on the document: empty, since the token went with the bar (private-repo/1p/plans/ui-shell/, B1 as overturned). */
export async function topbarHeightToken(page: Page): Promise<string> {
  return page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--topbar-height").trim());
}
