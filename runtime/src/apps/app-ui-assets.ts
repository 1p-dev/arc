/**
 * The components Arc ships for apps to load, served beside the SDK (`app-serve.ts`): `__ui/org-chart.js`/`.css` and
 * `__ui/chat-thread.js`/`.css`, in any folder of the app, the way `__sdk.js` is. The files are built from the web UI's
 * own components (`ui/vite.apps-ui.config.ts`, `ui/vite.apps-ui-chat-thread.config.ts`, `npm run build:apps-ui` in `ui/`)
 * and shipped as plain files in `runtime/assets/apps/`, next to `sdk.js`; an app opts in with a script and a link tag,
 * and nothing is put in its head.
 *
 * - The names are a fixed list. A file of the app's own by one of these names under `__ui/` is never read, as with the
 *   SDK; any other name under `__ui/` is the app's own file, as any other path is.
 * - The shipped files are not the app's folder and not agent-writable, so they are read by their fixed names and no
 *   other path ever reaches the disk.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import { resolveArcAppsDir } from "./folders.js";

/** The virtual folder in an app's address space that holds the shipped components. */
export const APP_UI_DIR = "__ui";

/** Each shipped file, by its served name, with the type it is served as. */
export const APP_UI_FILES: Readonly<Record<string, string>> = {
  "org-chart.js": "text/javascript; charset=utf-8",
  "org-chart.css": "text/css; charset=utf-8",
  "chat-thread.js": "text/javascript; charset=utf-8",
  "chat-thread.css": "text/css; charset=utf-8",
  "inter-latin.woff2": "font/woff2",
};

/**
 * The shipped file a request path names, or null: the path's last two segments are `__ui` and one of `APP_UI_FILES`,
 * whatever folder of the app it is under. `rel` is already a plain relative path (`appServePathProblem`).
 */
export function appUiFileOf(rel: string): string | null {
  const segments = rel.split("/");
  const file = segments.at(-1) ?? "";
  return segments.length >= 2 && segments.at(-2) === APP_UI_DIR && Object.hasOwn(APP_UI_FILES, file) ? file : null;
}

/** A shipped file's bytes, or null when this build has none. */
export async function readShippedUiFile(file: string): Promise<Buffer | null> {
  if (!Object.hasOwn(APP_UI_FILES, file)) {
    return null;
  }
  try {
    return await readFile(path.join(resolveArcAppsDir(), file));
  } catch {
    return null;
  }
}
