/**
 * Where the bundled agent template gallery is.
 *
 * The gallery is CONTENT and content ships with the plugin, so it is not under
 * the state dir or the config home the way the rest of `paths.ts` is. It sits
 * wherever this installation put the plugin, and that is three different places:
 *
 * - **the image**, which copies the plugin next to the gateway
 *   (`<gateway package root>/team-orchestration/templates`);
 * - **a bare-metal install**, which unpacks it under the config home
 *   (`<config home>/extensions/team-orchestration/templates`);
 * - **a source checkout**, where it is the repo's own `plugin/templates`.
 *
 * WHY THIS IS NOT ADJACENCY. The loader used to find the gallery with
 * `import.meta.url` plus `..`, which works only while the loader lives inside
 * the plugin bundle. Compiled into the gateway the same trick resolves a
 * directory no tenant has, and the miss is SILENT: a missing templates dir is
 * legitimately "no templates" to the loader, so the Forge would simply show an
 * empty gallery and nothing would fail. `shipped-notes.ts` carries the same
 * scar for release notes, and `plugins/bundled-dir.ts` the same three-layout
 * problem for extensions; this is that fact for templates, in the one place
 * layout facts live.
 *
 * A source checkout is preferred over an installed copy when we are in one,
 * mirroring `plugins/bundled-dir.ts`: a developer running from source means the
 * repo's templates, not whatever an unrelated local install happens to hold.
 *
 * The three-layout answer itself is `bundled-plugin-dir.ts`, extracted when
 * chunk 20 needed the same one for the plugin's `skills/` directory. This is
 * the templates-shaped face of it and answers exactly as it did.
 */

import {
  BUNDLED_PLUGIN_ID,
  easyBundledPluginDirCandidates,
  resolveEasyBundledPluginDir,
} from "./bundled-plugin-dir.js";

type Env = NodeJS.ProcessEnv;

/** The plugin that ships the gallery. Its id is the loader's, not a new fact. */
export const BUNDLED_TEMPLATES_PLUGIN_ID = BUNDLED_PLUGIN_ID;
export const BUNDLED_TEMPLATES_DIRNAME = "templates";

/**
 * The candidate gallery directories for a given gateway package root, in
 * preference order. Pure: it reads the filesystem only to tell a source
 * checkout from an installed package, and never to choose between installs.
 *
 * Exported so the three layouts can be pinned without a real install of each.
 */
export function easyBundledTemplatesDirCandidates(
  packageRoot: string | null,
  env: Env = process.env,
): string[] {
  return easyBundledPluginDirCandidates(packageRoot, BUNDLED_TEMPLATES_DIRNAME, env);
}

/**
 * The bundled gallery directory for this installation.
 *
 * Returns the first candidate that exists. When none does, it returns the
 * bare-metal path -- the place an install that has a gallery would put one --
 * so the caller's "no such directory" stays the same shape it has always been
 * rather than becoming an exception at a new layer.
 */
export function resolveEasyBundledTemplatesDir(env: Env = process.env): string {
  return resolveEasyBundledPluginDir(BUNDLED_TEMPLATES_DIRNAME, env);
}
