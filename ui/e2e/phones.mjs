/**
 * The phones every mobile-shell browser test and shot uses (private-repo/1p/plans/mobile-shell/details/build-plan.md,
 * "the phone sizes every browser test uses"), and the one way to give Chromium a phone's safe areas. Plain JavaScript,
 * so a spec and a `node` shoot script read the same table.
 *
 * Chromium is not iOS: these hold the layout's rules, and a look on a real phone holds what iOS draws.
 *
 * @typedef {{ name: string, label: string, width: number, height: number, top: number, bottom: number }} Phone
 */

/** @type {readonly Phone[]} */
export const PHONES = [
  { name: "iphone-se", label: "iPhone SE", width: 375, height: 667, top: 20, bottom: 0 },
  { name: "iphone-14", label: "iPhone 14", width: 390, height: 844, top: 47, bottom: 34 },
  { name: "iphone-14-pro-max", label: "iPhone 14 Pro Max, Frank's", width: 430, height: 932, top: 59, bottom: 34 },
  { name: "pixel-7", label: "Pixel 7, three-button navigation", width: 412, height: 915, top: 0, bottom: 0 },
  { name: "pixel-7-edge", label: "Pixel 7, drawn edge to edge", width: 412, height: 915, top: 24, bottom: 24 },
  // An Android phone with a camera cutout in its status bar and the gesture bar, drawn edge to edge: its cutout makes the
  // top inset taller than the status bar alone. The safe-area tokens read the phone's own env(safe-area-inset-*), so
  // this is the same four values as an iPhone (Frank's question, 2026-11-15, mobile shell decisions, section 02).
  { name: "galaxy-s23", label: "Galaxy S23, a camera cutout and the gesture bar", width: 360, height: 780, top: 40, bottom: 16 },
  { name: "narrowest", label: "The narrowest", width: 320, height: 568, top: 20, bottom: 0 },
];

/** @param {string} name */
export function phone(name) {
  const found = PHONES.find((entry) => entry.name === name);
  if (!found) throw new Error(`no phone named ${name}`);
  return found;
}

/**
 * Gives the page a phone's safe areas, so `env(safe-area-inset-*)` reads them: Chromium's
 * `Emulation.setSafeAreaInsetsOverride` over a CDP session of the page's own, set before the page loads. It gave the top
 * 59px and the bottom 34px in the repository's Chromium on 2026-11-15 (the plan's audit).
 *
 * @param {import("@playwright/test").Page} page
 * @param {{ top?: number, bottom?: number, left?: number, right?: number }} insets
 */
export async function setSafeAreaInsets(page, { top = 0, bottom = 0, left = 0, right = 0 }) {
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setSafeAreaInsetsOverride", { insets: { top, bottom, left, right } });
  return session;
}
