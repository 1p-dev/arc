/**
 * Where the bundled agent template gallery is.
 *
 * The gallery is CONTENT and content ships as runtime assets (ruling R4), so
 * it is not under the state dir or the config home the way the rest of
 * `paths.ts` is: it is `<runtime package root>/assets/templates` in every
 * layout -- the repo's `runtime/assets/templates` in a source checkout,
 * `/app/assets/templates` in the image, the installed package's `assets/`
 * on bare metal.
 *
 * WHY THIS IS NOT ADJACENCY. The loader used to find the gallery with
 * `import.meta.url` plus `..`, which works only while the loader lives inside
 * the plugin bundle. Compiled into the runtime the same trick resolves a
 * directory no tenant has, and the miss is SILENT: a missing templates dir is
 * legitimately "no templates" to the loader, so the Forge would simply show an
 * empty gallery and nothing would fail. `shipped-notes.ts` carries the same
 * scar for release notes, and `plugins/bundled-dir.ts` the same three-layout
 * problem for extensions; this is that fact for templates, in the one place
 * layout facts live.
 *
 * The layout answer itself is `bundled-content-dir.ts`, extracted when chunk
 * 20 needed the same one for the shipped `skills/` directory and collapsed to
 * one rung by ruling R4. This is the templates-shaped face of it.
 */

import { playerOneBundledContentDirCandidates, resolvePlayerOneBundledContentDir } from "./bundled-content-dir.js";

type Env = NodeJS.ProcessEnv;

export const BUNDLED_TEMPLATES_DIRNAME = "templates";

/**
 * The candidate gallery directories for a given runtime package root -- one
 * per layout the content fact knows, which since ruling R4 is one:
 * `<package root>/assets/templates`.
 *
 * Exported so the layout can be pinned without a real install.
 */
export function playerOneBundledTemplatesDirCandidates(packageRoot: string | null, env: Env = process.env): string[] {
  return playerOneBundledContentDirCandidates(packageRoot, BUNDLED_TEMPLATES_DIRNAME, env);
}

/**
 * The bundled gallery directory for this installation.
 *
 * Returns the first candidate that exists. When none does, it returns the
 * bare-metal path -- the place an install that has a gallery would put one --
 * so the caller's "no such directory" stays the same shape it has always been
 * rather than becoming an exception at a new layer.
 */
export function resolvePlayerOneBundledTemplatesDir(env: Env = process.env): string {
  return resolvePlayerOneBundledContentDir(BUNDLED_TEMPLATES_DIRNAME, env);
}
