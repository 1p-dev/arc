/**
 * Whether `plugins.allow` leaves the router plugin out. The provider loader then drops the address in the plugin's own
 * config (`plugins/providers.runtime.ts`), so nothing calls it. An absent or empty list leaves no plugin out.
 */
export function routerPluginOutsideAllow(allow: unknown): boolean {
  if (!Array.isArray(allow)) {
    return false;
  }
  const ids = allow.flatMap((id: unknown) => (typeof id === "string" && id.trim() ? [id.trim()] : []));
  return ids.length > 0 && !ids.includes("cliproxy");
}
