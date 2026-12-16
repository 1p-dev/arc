import fsSync from "node:fs";
import path from "node:path";

/**
 * A Chromium for the gateway's own document rendering ("Download as PDF" on a
 * workspace file), found at a fixed path the way `system-python.ts` finds
 * python3, never by name on `PATH`, which begins with the group-writable tools
 * tree.
 *
 * In order: the Chrome Headless Shell the image installs under /opt
 * (root-owned on amd64; on arm64 a symlink to Playwright's arm64 headless_shell;
 * Dockerfile `final-runtime`), then the browser of the bundled
 * Playwright's own registry, which the caller passes in because only it loads
 * playwright-core (the image's PLAYWRIGHT_BROWSERS_PATH, a host's
 * ~/.cache/ms-playwright: the gateway user's own tree, which the config env
 * and a skill's env cannot move), then the system browsers. Ubuntu's
 * `chromium-browser` and `/snap/bin/chromium` are left out: the snap's private
 * /tmp keeps it from the profile Playwright hands it.
 */
const IMAGE_HEADLESS_SHELL = "/opt/chrome-headless-shell/chrome-headless-shell";

const SYSTEM_CHROMIUM_CANDIDATES = [
  "/usr/bin/chromium",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
] as const;

function canExecute(binPath: string): boolean {
  try {
    fsSync.accessSync(binPath, fsSync.constants.X_OK);
    return fsSync.statSync(binPath).isFile();
  } catch {
    return false;
  }
}

/** An absolute Chromium the gateway may run, or undefined when this host has none. */
export function resolveSystemChromium(playwrightRegistryPath?: string): string | undefined {
  for (const candidate of [IMAGE_HEADLESS_SHELL, playwrightRegistryPath, ...SYSTEM_CHROMIUM_CANDIDATES]) {
    if (candidate && path.isAbsolute(candidate) && canExecute(candidate)) {
      return candidate;
    }
  }
  return undefined;
}
