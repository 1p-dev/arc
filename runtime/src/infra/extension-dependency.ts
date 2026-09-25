import { createRequire } from "node:module";

/**
 * Require a dependency that only an extension's own node_modules holds: one the
 * build keeps external and stages into dist/extensions/<id>/node_modules
 * (#833, #838).
 *
 * `fromUrl` is the calling module's `import.meta.url`. In source, and wherever
 * the caller stays inside its extension, a require anchored there finds the
 * dependency. The build moves most extension modules into shared chunks at the
 * dist root, where that require finds nothing, so the second anchor is
 * `./extensions/<id>/` as seen from the dist root. Only a missing module moves
 * on to the next anchor; any other failure is the dependency's own and is
 * thrown as it is. Callers type and cache the result.
 */
export function requireExtensionDependency(fromUrl: string, extensionId: string, specifier: string): unknown {
  const anchors = [fromUrl, new URL(`./extensions/${extensionId}/index.js`, fromUrl).href];
  let notFound: unknown;
  for (const anchor of anchors) {
    try {
      return createRequire(anchor)(specifier);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "MODULE_NOT_FOUND") {
        throw error;
      }
      notFound ??= error;
    }
  }
  throw notFound;
}
