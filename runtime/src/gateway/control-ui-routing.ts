import { LEGACY_SIDEKICK_ROUTE } from "../canon/legacy-names.js";
import { isReadHttpMethod } from "./control-ui-http-utils.js";

export type ControlUiRequestClassification =
  | { kind: "not-control-ui" }
  | { kind: "not-found" }
  | { kind: "redirect"; location: string }
  | { kind: "serve" };

const ROOT_MOUNTED_GATEWAY_PROBE_PATHS = new Set(["/health", "/healthz", "/ready", "/readyz"]);
const ROOT_MOUNTED_NON_UI_PREFIXES = ["/api", "/oauth", "/plugins"] as const;

function isRootMountedNonUiPath(pathname: string): boolean {
  return ROOT_MOUNTED_NON_UI_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

export function classifyControlUiRequest(params: {
  basePath: string;
  pathname: string;
  search: string;
  method: string | undefined;
}): ControlUiRequestClassification {
  const { basePath, pathname, search, method } = params;
  if (!basePath) {
    if (pathname === "/ui" || pathname.startsWith("/ui/")) {
      return { kind: "not-found" };
    }
    // Keep core probe routes outside the root-mounted SPA catch-all so the
    // runtime probe handler can answer them even when the Control UI owns `/`.
    if (ROOT_MOUNTED_GATEWAY_PROBE_PATHS.has(pathname)) {
      return { kind: "not-control-ui" };
    }
    // Keep non-UI HTTP namespaces outside the root-mounted Control UI SPA
    // fallback so unmatched endpoints retain the runtime's plain 404 response.
    if (isRootMountedNonUiPath(pathname)) {
      return { kind: "not-control-ui" };
    }
    if (!isReadHttpMethod(method)) {
      return { kind: "not-control-ui" };
    }
    return { kind: "serve" };
  }

  if (!pathname.startsWith(`${basePath}/`) && pathname !== basePath) {
    return { kind: "not-control-ui" };
  }
  if (!isReadHttpMethod(method)) {
    return { kind: "not-control-ui" };
  }
  if (pathname === basePath) {
    return { kind: "redirect", location: `${basePath}/${search}` };
  }
  return { kind: "serve" };
}

/**
 * The Sidekick presentations: `?presentation=compact` on a chat route
 * (`/chat`, `/chat/<agentId>`, `/chat/<sessionPath>`), which the companion's
 * chat windows and the extension load with the shell hidden, and
 * `?presentation=sidebar` on the panel's own page (`/sidekick`, `/sidekick/<agentId>`,
 * `/sidekick/<agentId>/<sessionId>`), which the companion's side panel loads, and
 * `?presentation=viewer` on `/sidekick/view`, one file in a native viewer window
 * (planning/sidekick/SIDEBAR.md, "Previews"). Each flag belongs to its own
 * base: the sidebar flag on `/chat`, or the compact flag on `/sidekick`, is
 * nobody's.
 *
 * The web UI owns the same rule in `ui/src/lib/presentation.ts` and decides
 * what the page renders; this copy exists because the gateway must answer the
 * document request with the right `frame-ancestors` before any JavaScript runs.
 * Keep the two in step: they are one contract split by the wire.
 *
 * The route table is exported because a third reader needs it: the UI image
 * serves the SPA from nginx on k8s tenants, where no gateway is in the path,
 * and runtime/scripts/generate-ui-nginx-policy.ts turns this table into the
 * nginx `map` that image uses. Generated from here rather than transcribed, so
 * a new presentation route reaches the tenant image by editing this array.
 *
 * An Easy Rider build, still installed while Sidekick waits for its signing
 * keys, loads the panel and the viewer under their old base, `/rider`
 * (operator ruling 45). Those two routes are framed the same way.
 */
export const SIDEKICK_PRESENTATION_ROUTES = [
  { presentation: "compact", base: "/chat" },
  { presentation: "sidebar", base: "/sidekick" },
  { presentation: "viewer", base: "/sidekick/view" },
  { presentation: "sidebar", base: LEGACY_SIDEKICK_ROUTE },
  { presentation: "viewer", base: `${LEGACY_SIDEKICK_ROUTE}/view` },
] as const;

export function isCompactPresentationRequest(params: { basePath: string; pathname: string; search: string }): boolean {
  const { basePath, pathname, search } = params;
  const uiPath = basePath && pathname.startsWith(`${basePath}/`) ? pathname.slice(basePath.length) : pathname;
  const presentation = new URLSearchParams(search).get("presentation");
  return SIDEKICK_PRESENTATION_ROUTES.some(
    (route) => route.presentation === presentation && (uiPath === route.base || uiPath.startsWith(`${route.base}/`)),
  );
}
