import {
  loadModelCatalog as loadModelCatalogImpl,
  resetModelCatalogCache as resetModelCatalogCacheImpl,
} from "./model-catalog.js";

type ModelCatalogModule = typeof import("./model-catalog.js");

/**
 * Executable wrappers keep this module as a real lazy chunk boundary. A
 * transparent re-export lets the bundler collapse the boundary into
 * model-catalog, which is also imported eagerly by other entry points.
 */
export function loadModelCatalog(
  ...args: Parameters<ModelCatalogModule["loadModelCatalog"]>
): ReturnType<ModelCatalogModule["loadModelCatalog"]> {
  return loadModelCatalogImpl(...args);
}

export function resetModelCatalogCache(
  ...args: Parameters<ModelCatalogModule["resetModelCatalogCache"]>
): ReturnType<ModelCatalogModule["resetModelCatalogCache"]> {
  return resetModelCatalogCacheImpl(...args);
}
