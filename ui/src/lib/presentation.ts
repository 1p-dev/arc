import {
  LEGACY_SIDEKICK_SURFACES,
  normalizeLegacySidekickSurface,
} from "../../../runtime/src/canon/legacy-names.js";
import {
  LEGACY_SIDEKICK_ROUTE,
  SIDEKICK_ROUTE,
  isSidekickPath,
  isSidekickViewPath,
  parseChatRoute,
  sidekickPathForChatPath,
  sidekickPathOnBase,
} from "./chat-routes";

/**
 * The compact presentation: one chat with all its widgets and none of the app
 * shell, for a window that already knows which conversation it is.
 *
 * It is a query flag on the existing chat routes rather than a route of its
 * own -- `?presentation=compact` on `/chat/<agentId>` or `/chat/<sessionPath>`
 * -- so every deep link the app, the agents and the shortcuts already write
 * keeps working, and one URL serves both Sidekick surfaces: the companion's
 * native window and the extension's side panel (private-repo/1p/plans/sidekick/:
 * INTEGRATION.md "Native agent shortcuts and chat windows", EXTENSION.md).
 *
 * The side panel (`?presentation=sidebar`) is the second value. It is a page
 * of its own -- `/sidekick`, made for the companion's desktop web view -- because
 * the panel draws a header, a chat list and the pickers AROUND the chat rather
 * than replacing the shell with it (private-repo/1p/plans/sidekick/sections/24-side-panel.md). It carries
 * the same surface and environment identifiers, and the gateway frames it the
 * same way.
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
/**
 * The desktop side panel (private-repo/1p/plans/sidekick/sections/24-side-panel.md). Same identifiers as
 * the compact window and the same framing rule, but its own page: `/sidekick`,
 * built for the companion's web view and reached nowhere else in the site's
 * navigation. The panel draws the header, the chat list and the pickers around
 * the ordinary chat, which renders below it exactly as a compact window does.
 */
export const SIDEBAR_PRESENTATION = "sidebar";
/**
 * One file on its own, for the native viewer window (SIDEBAR.md, "Previews").
 * The panel opens `/sidekick/view?...&presentation=viewer` with `window.open`,
 * and the companion turns that one path into a native window around the site's
 * own file viewer -- resize, maximise, full screen and close then come from the
 * operating system rather than from anything we draw. In a plain browser with
 * no companion the same URL simply opens a tab, so the page needs no second
 * path.
 */
export const VIEWER_PRESENTATION = "viewer";
export const SURFACE_PARAM = "surface";

/** Presence surfaces a compact window may claim. Anything else is ignored, so
 *  a URL cannot register the window as the site-assist panel or a channel. */
export const PRESENTATION_SURFACES = ["sidekick-desktop", "sidekick-browser"] as const;
export type PresentationSurface = (typeof PRESENTATION_SURFACES)[number];

/**
 * Whether the window's host is an Easy Rider build: it names one of that
 * build's surfaces (runtime/src/canon/legacy-names.ts), as every one of its
 * windows does. That build is still installed while Sidekick waits for its
 * signing keys (operator ruling 45), and it speaks its own dialect: its panel
 * lives under the old base and its extension knows only the old frame
 * messages. `search` is the window's query, which carries the surface on every
 * navigation (`withPresentationSearch`).
 */
export function isLegacySidekickHost(search: string): boolean {
  const surface = new URLSearchParams(search).get(SURFACE_PARAM)?.trim() ?? "";
  return Object.prototype.hasOwnProperty.call(LEGACY_SIDEKICK_SURFACES, surface);
}

/** The panel's base for a window whose query is `search`: the old one for an Easy Rider host. */
export function sidekickBaseForSearch(search: string): string {
  return isLegacySidekickHost(search) ? LEGACY_SIDEKICK_ROUTE : SIDEKICK_ROUTE;
}

/**
 * The environment identifiers the host may report, matching the runtime's
 * allowlist (`SURFACE_ENV_KEYS` in runtime/src/sessions/surface-presence.ts).
 * One list split by the wire: the window puts these names on its URL, the
 * presence RPC sends them on, and the runtime drops anything it does not know.
 *
 * `hardware` is the machine in one phrase, `MacBook Air (Mac15,12), Apple M3,
 * 16 GB`, next to `device`, which is its name. The companion computes it and
 * the agent reads it, so it knows what computer it is looking at rather than
 * guessing from the OS (operator ruling, 2026-09-11).
 */
export const PRESENTATION_ENV_KEYS = [
  "os",
  "osVersion",
  "device",
  "hardware",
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
  /** The Sidekick side panel: its own page, with the chat inside it. */
  sidebar: boolean;
  /** One file on its own, for a native viewer window: no shell, no chat. */
  viewer: boolean;
  /** The presence surface this window reports, when it named a known one. */
  surface: PresentationSurface | null;
  /** The host environment, or null when the URL described none. */
  env: PresentationEnv | null;
};

/** The ordinary app: no Sidekick window, no surface, no environment. */
export const NO_PRESENTATION: Presentation = {
  compact: false,
  sidebar: false,
  viewer: false,
  surface: null,
  env: null,
};

/** True in any Sidekick presentation -- each is a window the companion opened, and
 *  each keeps every destination but its own out of its web view. */
export function isSidekickPresentation(presentation: Presentation): boolean {
  return presentation.compact || presentation.sidebar || presentation.viewer;
}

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
 * Read the presentation out of one location. Each value applies to its own
 * route only -- compact to the chat routes, sidebar to `/sidekick` -- so the flag
 * on any other page is ignored rather than stripping the shell off, say, Admin.
 */
export function parsePresentation(pathname: string, search: string): Presentation {
  const params = new URLSearchParams(search);
  const value = params.get(PRESENTATION_PARAM);
  if (
    value !== COMPACT_PRESENTATION &&
    value !== SIDEBAR_PRESENTATION &&
    value !== VIEWER_PRESENTATION
  ) {
    return NO_PRESENTATION;
  }

  // Each presentation owns the route it was built for, and the gateway matches
  // the same prefix when it decides the response's frame-ancestors. Agreeing on
  // the narrow rule on both sides keeps the two identical.
  //
  // Compact: an explicit chat path only. `/` is a chat route too (the blank
  // main chat), but a compact window is always opened at a `/chat/...` URL
  // built by chat-routes.ts.
  //
  // Sidebar: the panel's own page, and nothing else. The flag on any other page
  // is ignored rather than wrapping, say, Admin in a chat panel.
  //
  // Viewer: `/sidekick/view` exactly, which is the one path the companion turns
  // into a native viewer window rather than handing to the default browser.
  const onOwnRoute =
    value === VIEWER_PRESENTATION
      ? isSidekickViewPath(pathname)
      : value === SIDEBAR_PRESENTATION
        ? isSidekickPath(pathname)
        : pathname !== "/" && !isSidekickPath(pathname) && parseChatRoute(pathname).kind !== "outside";
  if (!onOwnRoute) return NO_PRESENTATION;

  // An Easy Rider build names its surfaces by their old names; each is the
  // Sidekick surface it now is.
  const surfaceParam = normalizeLegacySidekickSurface(params.get(SURFACE_PARAM)?.trim() ?? "");
  const surface = (PRESENTATION_SURFACES as readonly string[]).includes(surfaceParam)
    ? (surfaceParam as PresentationSurface)
    : null;

  return {
    compact: value === COMPACT_PRESENTATION,
    sidebar: value === SIDEBAR_PRESENTATION,
    viewer: value === VIEWER_PRESENTATION,
    surface,
    env: readEnv(params),
  };
}

/** Every parameter the presentation owns, and the only ones an in-app
 *  navigation carries forward. */
const PRESENTATION_PARAMS: readonly string[] = [
  PRESENTATION_PARAM,
  SURFACE_PARAM,
  ...PRESENTATION_ENV_KEYS,
];

/**
 * Carry the presentation onto the next chat URL this window navigates to, and
 * keep that URL on the presentation's own route.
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
 *
 * The viewer presentation is deliberately not carried: that window shows one
 * file and navigates nowhere, so it has no next URL to carry anything onto.
 */
export function withPresentationSearch(target: string, search: string): string {
  const carried = new URLSearchParams(search);
  const value = carried.get(PRESENTATION_PARAM);
  if (value !== COMPACT_PRESENTATION && value !== SIDEBAR_PRESENTATION) return target;
  const [rawPath, query = ""] = target.split("?");
  // The side panel has exactly one allowed destination, its own page
  // (SIDEBAR.md, "Navigation policy"), so a chat URL the page builds for
  // itself is rebased onto `/sidekick` rather than followed off the panel. A
  // target that is not a chat route at all is left alone; nothing in the chat
  // page builds one.
  //
  // An Easy Rider build keeps its panel on the old base and sends any other
  // path to the browser, so a panel it hosts is rebased onto that one instead.
  const path =
    value === SIDEBAR_PRESENTATION
      ? sidekickPathOnBase(sidekickPathForChatPath(rawPath) ?? rawPath, sidekickBaseForSearch(search))
      : rawPath;
  const params = new URLSearchParams(query);
  for (const key of PRESENTATION_PARAMS) {
    const value = carried.get(key);
    if (value === null || params.has(key)) continue;
    params.set(key, value);
  }
  const next = params.toString();
  return next ? `${path}?${next}` : path;
}
