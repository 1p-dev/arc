import { escapeRegExp } from "../../utils.js";
import { isAgentBrowserExecution, withBrowserAgentCall } from "../agent-activity.js";
import type { BrowserRouteContext } from "../server-context.js";
import { registerBrowserRoutes } from "./index.js";
import type { BrowserRequest, BrowserResponse, BrowserRouteRegistrar } from "./types.js";

type BrowserDispatchRequest = {
  method: "GET" | "POST" | "DELETE";
  path: string;
  query?: Record<string, unknown>;
  body?: unknown;
  signal?: AbortSignal;
  /** The caller's own deadline, handed to the action watchdog (#675). */
  transportTimeoutMs?: number;
};

type BrowserDispatchResponse = {
  status: number;
  body: unknown;
};

type RouteEntry = {
  method: BrowserDispatchRequest["method"];
  path: string;
  regex: RegExp;
  paramNames: string[];
  handler: (req: BrowserRequest, res: BrowserResponse) => void | Promise<void>;
};

function compileRoute(path: string): { regex: RegExp; paramNames: string[] } {
  const paramNames: string[] = [];
  const parts = path.split("/").map((part) => {
    if (part.startsWith(":")) {
      const name = part.slice(1);
      paramNames.push(name);
      return "([^/]+)";
    }
    return escapeRegExp(part);
  });
  return { regex: new RegExp(`^${parts.join("/")}$`), paramNames };
}

function createRegistry() {
  const routes: RouteEntry[] = [];
  const register = (method: RouteEntry["method"]) => (path: string, handler: RouteEntry["handler"]) => {
    const { regex, paramNames } = compileRoute(path);
    routes.push({ method, path, regex, paramNames, handler });
  };
  const router: BrowserRouteRegistrar = {
    get: register("GET"),
    post: register("POST"),
    delete: register("DELETE"),
  };
  return { routes, router };
}

function normalizePath(path: string) {
  if (!path) {
    return "/";
  }
  return path.startsWith("/") ? path : `/${path}`;
}

const AGENT_ACTIVITY_EXCLUDED_PATHS = new Set(["/", "/profiles", "/start", "/stop", "/reset-profile"]);

function shouldTrackAgentActivity(path: string): boolean {
  return !AGENT_ACTIVITY_EXCLUDED_PATHS.has(path) && !path.startsWith("/profiles/");
}

function requestedProfileName(query: Record<string, unknown>, body: unknown): string | undefined {
  if (typeof query.profile === "string" && query.profile.trim()) {
    return query.profile.trim();
  }
  if (body && typeof body === "object") {
    const value = (body as Record<string, unknown>).profile;
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

export function createBrowserRouteDispatcher(ctx: BrowserRouteContext) {
  const registry = createRegistry();
  registerBrowserRoutes(registry.router, ctx);

  return {
    dispatch: async (req: BrowserDispatchRequest): Promise<BrowserDispatchResponse> => {
      const method = req.method;
      const path = normalizePath(req.path);
      const query = req.query ?? {};
      const body = req.body;
      const signal = req.signal;
      const transportTimeoutMs = req.transportTimeoutMs;

      const match = registry.routes.find((route) => {
        if (route.method !== method) {
          return false;
        }
        return route.regex.test(path);
      });
      if (!match) {
        return { status: 404, body: { error: "Not Found" } };
      }

      const exec = match.regex.exec(path);
      const params: Record<string, string> = {};
      if (exec) {
        for (const [idx, name] of match.paramNames.entries()) {
          const value = exec[idx + 1];
          if (typeof value === "string") {
            try {
              params[name] = decodeURIComponent(value);
            } catch {
              return {
                status: 400,
                body: { error: `invalid path parameter encoding: ${name}` },
              };
            }
          }
        }
      }

      let status = 200;
      let payload: unknown = undefined;
      const res: BrowserResponse = {
        status(code) {
          status = code;
          return res;
        },
        json(bodyValue) {
          payload = bodyValue;
        },
      };

      const invokeHandler = async () => {
        await match.handler(
          {
            params,
            query,
            body,
            signal,
            transportTimeoutMs,
          },
          res,
        );
      };

      try {
        let agentProfile: { name: string; cdpUrl: string } | undefined;
        if (shouldTrackAgentActivity(path) && isAgentBrowserExecution()) {
          try {
            const profile = ctx.forProfile(requestedProfileName(query, body)).profile;
            if (profile.driver === "player-one") {
              agentProfile = { name: profile.name, cdpUrl: profile.cdpUrl };
            }
          } catch {
            // Let the route's normal profile resolution preserve its established error response.
          }
        }
        if (agentProfile) {
          await withBrowserAgentCall(agentProfile.name, agentProfile.cdpUrl, invokeHandler);
        } else {
          await invokeHandler();
        }
      } catch (err) {
        return { status: 500, body: { error: String(err) } };
      }

      return { status, body: payload };
    },
  };
}

export type { BrowserDispatchRequest, BrowserDispatchResponse };
