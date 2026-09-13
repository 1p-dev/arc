import type { IncomingMessage, ServerResponse } from "node:http";
import { normalizePluginHttpPath } from "./http-path.js";
import { findOverlappingPluginHttpRoute } from "./http-route-overlap.js";
import type { PluginHttpRouteRegistration, PluginRegistry } from "./registry.js";
import { requireActivePluginHttpRouteRegistry } from "./runtime.js";

export type PluginHttpRouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<boolean | void> | boolean | void;

/**
 * What became of a route registration.
 *
 * Every refusal below returns a no-op unregister, which a caller cannot tell
 * from a successful one. A channel whose health IS its route being bound needs
 * to know the difference, so it asks for it here rather than guessing from the
 * log.
 */
export type PluginHttpRouteOutcome = {
  registered: boolean;
  path: string | null;
  reason: string | null;
};

export function registerPluginHttpRoute(params: {
  path?: string | null;
  fallbackPath?: string | null;
  handler: PluginHttpRouteHandler;
  auth: PluginHttpRouteRegistration["auth"];
  match?: PluginHttpRouteRegistration["match"];
  replaceExisting?: boolean;
  pluginId?: string;
  source?: string;
  accountId?: string;
  log?: (message: string) => void;
  registry?: PluginRegistry;
  /** Told whether the route was actually bound, and why not when it was not. */
  onOutcome?: (outcome: PluginHttpRouteOutcome) => void;
}): () => void {
  const registry = params.registry ?? requireActivePluginHttpRouteRegistry();
  const routes = registry.httpRoutes ?? [];
  registry.httpRoutes = routes;

  const normalizedPath = normalizePluginHttpPath(params.path, params.fallbackPath);
  const suffix = params.accountId ? ` for account "${params.accountId}"` : "";
  if (!normalizedPath) {
    params.log?.(`plugin: webhook path missing${suffix}`);
    params.onOutcome?.({ registered: false, path: null, reason: "webhook path missing" });
    return () => {};
  }

  const routeMatch = params.match ?? "exact";
  const overlappingRoute = findOverlappingPluginHttpRoute(routes, {
    path: normalizedPath,
    match: routeMatch,
  });
  if (overlappingRoute && overlappingRoute.auth !== params.auth) {
    params.log?.(
      `plugin: route overlap denied at ${normalizedPath} (${routeMatch}, ${params.auth})${suffix}; ` +
        `overlaps ${overlappingRoute.path} (${overlappingRoute.match}, ${overlappingRoute.auth}) ` +
        `owned by ${overlappingRoute.pluginId ?? "unknown-plugin"} (${overlappingRoute.source ?? "unknown-source"})`,
    );
    params.onOutcome?.({
      registered: false,
      path: normalizedPath,
      reason: `route overlaps ${overlappingRoute.path} owned by ${overlappingRoute.pluginId ?? "unknown-plugin"}`,
    });
    return () => {};
  }
  const existingIndex = routes.findIndex((entry) => entry.path === normalizedPath && entry.match === routeMatch);
  if (existingIndex >= 0) {
    const existing = routes[existingIndex];
    if (!existing) {
      params.onOutcome?.({ registered: false, path: normalizedPath, reason: "route table entry vanished" });
      return () => {};
    }
    if (!params.replaceExisting) {
      params.log?.(
        `plugin: route conflict at ${normalizedPath} (${routeMatch})${suffix}; owned by ${existing.pluginId ?? "unknown-plugin"} (${existing.source ?? "unknown-source"})`,
      );
      params.onOutcome?.({
        registered: false,
        path: normalizedPath,
        reason: `route already owned by ${existing.pluginId ?? "unknown-plugin"}`,
      });
      return () => {};
    }
    if (existing.pluginId && params.pluginId && existing.pluginId !== params.pluginId) {
      params.log?.(
        `plugin: route replacement denied for ${normalizedPath} (${routeMatch})${suffix}; owned by ${existing.pluginId}`,
      );
      params.onOutcome?.({
        registered: false,
        path: normalizedPath,
        reason: `route replacement denied; owned by ${existing.pluginId}`,
      });
      return () => {};
    }
    const pluginHint = params.pluginId ? ` (${params.pluginId})` : "";
    params.log?.(`plugin: replacing stale webhook path ${normalizedPath} (${routeMatch})${suffix}${pluginHint}`);
    routes.splice(existingIndex, 1);
  }

  const entry: PluginHttpRouteRegistration = {
    path: normalizedPath,
    handler: params.handler,
    auth: params.auth,
    match: routeMatch,
    pluginId: params.pluginId,
    source: params.source,
  };
  routes.push(entry);
  params.onOutcome?.({ registered: true, path: normalizedPath, reason: null });

  return () => {
    const index = routes.indexOf(entry);
    if (index >= 0) {
      routes.splice(index, 1);
    }
  };
}
