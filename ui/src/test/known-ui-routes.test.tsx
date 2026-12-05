import { isValidElement, type ReactElement, type ReactNode } from "react";
import { createRoutesFromChildren, type RouteObject } from "react-router-dom";
import { beforeAll, describe, expect, it } from "vitest";
import { LEGACY_ROUTE_MAP } from "@/lib/legacy-routes";

/**
 * The gateway and the UI image's nginx answer a path the web UI has no page
 * under with 404 rather than a 200 app shell (#9), and they tell the two apart
 * by the first path segment, from one list: KNOWN_UI_ROUTE_PREFIXES in
 * runtime/src/gateway/control-ui-routing.ts. The UI cannot import that file
 * (its build type-checks ui/ alone), so this holds the list to the app's own
 * route table, read the way the boot preload reads it (preloadRouteChunks in
 * src/lib/route-preload.ts), and to the legacy redirects.
 *
 * Both directions matter. A route missing from the list answers 404 on both
 * servers while the page still renders, which reads as broken to any monitor
 * or caller checking the status. A list entry with no route behind it answers
 * 200 for a path that renders NotFound, which is the bug #9 was about.
 */

type Routing = {
  KNOWN_UI_ROUTE_PREFIXES: readonly string[];
  isKnownUiRoutePath: (uiPath: string) => boolean;
};

// The runtime's own module, loaded through import.meta.glob rather than an
// import. Vite analyses a glob like an import, so it may load a file outside
// ui/ (a computed `import()` is refused there under the jsdom environment),
// and the UI's type-check does not follow a glob, so the image build, which
// copies only ui/ and a few named runtime files, never needs this one.
const ROUTING_MODULES = import.meta.glob<Routing>("../../../runtime/src/gateway/control-ui-routing.ts", {
  eager: true,
});

let routing: Routing;
let appRoutePaths: string[];

/** Every route path in the table, made absolute against its parents. */
function routePaths(routes: RouteObject[], parent = ""): string[] {
  const out: string[] = [];
  for (const route of routes) {
    const own = route.path;
    const full = own === undefined ? parent : own.startsWith("/") ? own : `${parent.replace(/\/$/u, "")}/${own}`;
    if (own !== undefined) {
      out.push(full);
    }
    if (route.children) {
      out.push(...routePaths(route.children, full));
    }
  }
  return out;
}

/** The first segment as the list spells it (`/chat`), or null for the root and the catch-all. */
function topLevel(routePath: string): string | null {
  const first = routePath.split("/").find((segment) => segment.length > 0);
  if (first === undefined || first === "*") {
    return null;
  }
  expect(first, `${routePath}: a top-level route segment cannot be a parameter`).not.toMatch(/^:/u);
  return `/${first.toLowerCase()}`;
}

beforeAll(async () => {
  const modules = Object.values(ROUTING_MODULES);
  expect(modules, "runtime/src/gateway/control-ui-routing.ts has moved: re-point this glob").toHaveLength(1);
  routing = modules[0];
  // App.tsx starts the current URL's page chunk as it loads; a path that only
  // the catch-all matches keeps that to the small NotFound page.
  window.history.replaceState(null, "", "/__known-ui-routes-test__");
  const { appRoutes } = (await import("@/App")) as { appRoutes: ReactElement<{ children: ReactNode }> };
  expect(isValidElement(appRoutes)).toBe(true);
  appRoutePaths = routePaths(createRoutesFromChildren(appRoutes.props.children));
}, 60_000);

describe("the known UI routes the servers answer 200 for (#9)", () => {
  it("reads a real route table", () => {
    // A walk that found nothing would make every check below vacuous.
    expect(appRoutePaths.length).toBeGreaterThan(50);
    expect(appRoutePaths).toContain("/chat/*");
    expect(appRoutePaths).toContain("/*");
  });

  it("lists the first segment of every route in App.tsx", () => {
    const known = new Set(routing.KNOWN_UI_ROUTE_PREFIXES);
    for (const routePath of appRoutePaths) {
      const top = topLevel(routePath);
      if (top !== null) {
        expect(known.has(top), `${routePath} needs ${top} in KNOWN_UI_ROUTE_PREFIXES`).toBe(true);
      }
    }
  });

  it("lists the first segment of every legacy path", () => {
    const known = new Set(routing.KNOWN_UI_ROUTE_PREFIXES);
    for (const [from] of LEGACY_ROUTE_MAP) {
      const top = topLevel(from);
      expect(top, from).not.toBeNull();
      expect(known.has(top!), `${from} needs ${top} in KNOWN_UI_ROUTE_PREFIXES`).toBe(true);
    }
  });

  it("lists nothing the app has no page under", () => {
    const routed = new Set(
      [...appRoutePaths, ...LEGACY_ROUTE_MAP.map(([from]) => from)].map(topLevel).filter((t) => t !== null),
    );
    for (const prefix of routing.KNOWN_UI_ROUTE_PREFIXES) {
      expect(routed.has(prefix), `${prefix} is in KNOWN_UI_ROUTE_PREFIXES with no route under it`).toBe(true);
    }
  });

  it("spells each entry as one lowercase segment", () => {
    for (const prefix of routing.KNOWN_UI_ROUTE_PREFIXES) {
      expect(prefix).toMatch(/^\/[a-z0-9][a-z0-9-]*$/u);
    }
    expect(new Set(routing.KNOWN_UI_ROUTE_PREFIXES).size).toBe(routing.KNOWN_UI_ROUTE_PREFIXES.length);
  });

  it("agrees with the app on a few concrete paths", () => {
    for (const routed of ["/", "/chat/agent/main/aa/0f2c", "/admin/models/routing", "/admin/memory/accounts", "/settings/models", "/sidekick/view"]) {
      expect(routing.isKnownUiRoutePath(routed), routed).toBe(true);
    }
    for (const unknown of ["/this-path-does-not-exist-xyz123", "/v1/models", "/chatter", "/user/jane.doe"]) {
      expect(routing.isKnownUiRoutePath(unknown), unknown).toBe(false);
    }
  });
});
