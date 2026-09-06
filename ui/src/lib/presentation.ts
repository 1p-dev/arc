import { parseChatRoute } from "./chat-routes";

/**
 * The compact presentation: one chat with all its widgets and none of the app
 * shell, for a window that already knows which conversation it is.
 *
 * It is a query flag on the existing chat routes rather than a route of its
 * own -- `?presentation=compact` on `/chat/<agentId>` or `/chat/<sessionPath>`
 * -- so every deep link the app, the agents and the shortcuts already write
 * keeps working, and one URL serves both Rider surfaces: the companion's
 * native window and the extension's side panel (planning/easy-rider:
 * INTEGRATION.md "Native agent shortcuts and chat windows", EXTENSION.md).
 *
 * The gateway reads the same rule in runtime/src/gateway/control-ui-routing.ts
 * to decide the `frame-ancestors` for the document response, before any of this
 * runs. The two are one contract split by the wire; keep them in step.
 *
 * The window also says what it is: `surface` names the presence surface it
 * reports itself as, and the environment parameters describe the host it runs
 * in. Both are identifiers only -- never credentials -- and both are capped, so
 * nothing a URL carries can grow the agent's prompt beyond one line.
 */
export const PRESENTATION_PARAM = "presentation";
export const COMPACT_PRESENTATION = "compact";
export const SURFACE_PARAM = "surface";

/** Presence surfaces a compact window may claim. Anything else is ignored, so
 *  a URL cannot register the window as the site-assist panel or a channel. */
export const PRESENTATION_SURFACES = ["rider-desktop", "rider-browser"] as const;
export type PresentationSurface = (typeof PRESENTATION_SURFACES)[number];

/** The environment identifiers the host may report, matching the runtime's
 *  allowlist (runtime/src/sessions/surface-presence.ts). */
export const PRESENTATION_ENV_KEYS = [
  "os",
  "osVersion",
  "device",
  "app",
  "appVersion",
  "browser",
  "browserVersion",
] as const;
export type PresentationEnvKey = (typeof PRESENTATION_ENV_KEYS)[number];
export type PresentationEnv = Partial<Record<PresentationEnvKey, string>>;

/** Per value. The runtime caps again on receipt; this one keeps a silly URL
 *  from travelling at all. */
export const PRESENTATION_ENV_VALUE_MAX = 64;

export type Presentation = {
  /** Hide the app shell: no sidebar, no top bar, no navigation. */
  compact: boolean;
  /** The presence surface this window reports, when it named a known one. */
  surface: PresentationSurface | null;
  /** The host environment, or null when the URL described none. */
  env: PresentationEnv | null;
};

/** The ordinary app: no compact window, no surface, no environment. */
export const NO_PRESENTATION: Presentation = { compact: false, surface: null, env: null };

function readEnv(params: URLSearchParams): PresentationEnv | null {
  const env: PresentationEnv = {};
  let kept = 0;
  for (const key of PRESENTATION_ENV_KEYS) {
    const raw = params.get(key);
    if (raw === null) continue;
    const value = raw.trim().slice(0, PRESENTATION_ENV_VALUE_MAX);
    if (!value) continue;
    env[key] = value;
    kept += 1;
  }
  return kept > 0 ? env : null;
}

/**
 * Read the presentation out of one location. Compact applies to chat routes
 * only: the flag on any other page is ignored rather than stripping the shell
 * off, say, Admin.
 */
export function parsePresentation(pathname: string, search: string): Presentation {
  const params = new URLSearchParams(search);
  if (params.get(PRESENTATION_PARAM) !== COMPACT_PRESENTATION) return NO_PRESENTATION;
  // An explicit chat path only. `/` is a chat route too (the blank main chat),
  // but a compact window is always opened at a `/chat/...` URL built by
  // chat-routes.ts, and the gateway matches exactly that prefix when it decides
  // the response's frame-ancestors. Agreeing on the narrower rule keeps the two
  // sides identical.
  if (pathname === "/" || parseChatRoute(pathname).kind === "outside") return NO_PRESENTATION;

  const surfaceParam = params.get(SURFACE_PARAM)?.trim() ?? "";
  const surface = (PRESENTATION_SURFACES as readonly string[]).includes(surfaceParam)
    ? (surfaceParam as PresentationSurface)
    : null;

  return { compact: true, surface, env: readEnv(params) };
}

/** Every parameter the presentation owns, and the only ones an in-app
 *  navigation carries forward. */
const PRESENTATION_PARAMS: readonly string[] = [
  PRESENTATION_PARAM,
  SURFACE_PARAM,
  ...PRESENTATION_ENV_KEYS,
];

/**
 * Carry the presentation onto the next chat URL this window navigates to.
 *
 * The chat rewrites its own URL as you use it -- `/chat/main` canonicalises to
 * `/chat`, the first message moves to `/chat/agent/<id>/aa/<uuid>` -- and each
 * of those replaces the history entry. Without this the window's own address
 * loses the flag on the first such move, so a reload or a copied URL comes back
 * as the full app shell inside a frameless native window, and the gateway,
 * which reads the same flag off the document request, sends the wrong
 * `frame-ancestors` with it. The live document keeps its presentation either
 * way (PresentationContext decides it once), so this is about the URL only.
 *
 * `target` is a path with an optional query of its own, which wins: only the
 * presentation parameters are carried, never the rest of the current query
 * (`forge`, `flowEdit`, `kickoff` and friends each have their own rules about
 * when they survive a navigation).
 */
export function withPresentationSearch(target: string, search: string): string {
  const carried = new URLSearchParams(search);
  if (carried.get(PRESENTATION_PARAM) !== COMPACT_PRESENTATION) return target;
  const [path, query = ""] = target.split("?");
  const params = new URLSearchParams(query);
  for (const key of PRESENTATION_PARAMS) {
    const value = carried.get(key);
    if (value === null || params.has(key)) continue;
    params.set(key, value);
  }
  const next = params.toString();
  return next ? `${path}?${next}` : path;
}
