import fs from "node:fs";
import path from "node:path";

/**
 * Window-manager configuration for the visual (noVNC) browser.
 *
 * Both visual surfaces -- the local TigerVNC session and the sandbox browser
 * container -- launch Chromium with `--no-startup-window`, so the browser has
 * no window at all when the session starts. Every window is created later, over
 * CDP, when an agent or a human opens the first tab. A one-shot `wmctrl`
 * maximise issued straight after launch therefore has nothing to act on, which
 * is why the browser showed up in a small window (#672).
 *
 * The window manager is the only component that sees those later windows, so
 * the maximised state is declared as an openbox rule matching every window
 * class. Openbox applies it when a window maps, and re-applies the maximised
 * geometry when TigerVNC changes the virtual screen size for a noVNC viewer.
 *
 * Openbox fills in its built-in defaults for every section a config file omits,
 * so this minimal document is a complete configuration. It is kept byte-identical
 * to the heredoc in `runtime/scripts/sandbox-browser-entrypoint.sh`, which cannot
 * import it; `visual-browser-openbox.test.ts` fails when the two drift.
 */
export const VISUAL_BROWSER_OPENBOX_CONFIG_XML = `<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
  <applications>
    <application class="*">
      <maximized>yes</maximized>
    </application>
  </applications>
</openbox_config>
`;

export const VISUAL_BROWSER_OPENBOX_CONFIG_FILENAME = "openbox-rc.xml";

/**
 * Write the openbox config into `directory` and return its path.
 *
 * Rewriting an existing file is deliberate: both callers run this on every
 * session start, and a config left behind by an older build must not survive.
 */
export function writeVisualBrowserOpenboxConfig(directory: string): string {
  const configPath = path.join(directory, VISUAL_BROWSER_OPENBOX_CONFIG_FILENAME);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(configPath, VISUAL_BROWSER_OPENBOX_CONFIG_XML, {
    encoding: "utf8",
    mode: 0o600,
  });
  return configPath;
}

/** Openbox arguments for a visual browser session that has `configPath` on disk. */
export function visualBrowserOpenboxArgs(configPath: string): string[] {
  return ["--sm-disable", "--config-file", configPath];
}
