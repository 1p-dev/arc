import type { ConnectionStatus, GatewayConfig } from "@/gateway/types";
import { normaliseUrl } from "@/gateway/settings";
import {
  LEGACY_SIDEKICK_FRAME_MESSAGE_PREFIXES,
  normalizeLegacySidekickFrameMessageType,
} from "../../../runtime/src/canon/legacy-names.js";
import type { Presentation } from "./presentation";

/**
 * The side panel, framed by the browser extension.
 *
 * The companion's web view is seeded by a script the shell installs before
 * the document runs (windows: ChatUrl.SeedScript). A browser extension has no
 * such hook into a cross-origin frame, so the panel and its host talk across
 * the frame boundary instead: the page says when it has no credentials, the
 * host answers with a one-time bootstrap token from the session it holds, and
 * the page pairs as its own device (private-repo/1p/plans/sidekick/sections/30-extension.md, "Reuse").
 * The other half of this contract is browser/chromium/src/shared/frame.ts in
 * the Sidekick repository; keep the two in step.
 *
 * Who may send what: the page listens to its parent window only, and only when
 * that parent is one of the Sidekick extensions, by the id its signing key pins
 * (SIDEKICK_EXTENSION_ORIGINS). The gateway's `frame-ancestors` keeps anything
 * else from framing the page at all; the pin here is the page's own check, so
 * the CSP is a second line rather than the only one. A seed may name the
 * page's own gateway and no other: the client offers its stored device token
 * to whatever URL the settings hold, so a seed that could move that URL could
 * collect the token. Nothing the page sends carries a secret; the one secret
 * the host sends is the token the page is about to spend, posted to this
 * page's origin alone.
 */

/** Page -> host: no credentials, the login form is what would show. */
export const SIDEKICK_FRAME_NEEDS_SIGN_IN = "sidekick:needs-sign-in";
/** Page -> host: connected. */
export const SIDEKICK_FRAME_SIGNED_IN = "sidekick:signed-in";
/** Host -> page: a gateway URL and a one-time bootstrap token to pair with. */
export const SIDEKICK_FRAME_SIGN_IN = "sidekick:sign-in";
/** Host -> page: end this page's own device and forget its credentials. */
export const SIDEKICK_FRAME_SIGN_OUT = "sidekick:sign-out";
/**
 * Page -> host: the person pressed the header's close. A desktop shell reads
 * `#close` from the address of the web view it owns; an extension cannot read
 * the address of a frame from another origin, so the framed panel says it
 * instead. Nothing rides with it, so it goes to "*" like the other two.
 */
export const SIDEKICK_FRAME_CLOSE_PANEL = "sidekick:close-panel";

/**
 * Host -> page: which tab the person is looking at now.
 *
 * The host and the title, and never the full URL: a query string is where a
 * document id, a search and a one-time token live, and none of them is needed
 * to say what somebody is looking at. `null` means there is nothing to say,
 * which a pause, an Off connection and a tab on the never-capture list all
 * amount to. The extension's half is `src/shared/frame.ts` in the Sidekick
 * repository; keep the two in step.
 */
export const SIDEKICK_FRAME_FRONT_TAB = "sidekick:front-tab";
/**
 * Page -> host: the chat this page is now showing.
 *
 * The path only. The host files it against the tab the person is looking at,
 * so that coming back to that tab comes back to this chat, and it has no
 * business knowing anything else about the conversation.
 */
export const SIDEKICK_FRAME_CHAT_HERE = "sidekick:chat-here";
/**
 * Host -> page: show the chat the tab now in front was last on.
 *
 * `null` means a tab this browser has not seen, so stay where you are rather
 * than following the tab they came from.
 */
export const SIDEKICK_FRAME_SHOW_CHAT = "sidekick:show-chat";

export type SidekickFrameFrontTab = {
  type: typeof SIDEKICK_FRAME_FRONT_TAB;
  site: { host: string; title: string } | null;
};

export type SidekickFrameSeed = { type: typeof SIDEKICK_FRAME_SIGN_IN; url: string; bootstrapToken: string };
export type SidekickFrameShowChat = { type: typeof SIDEKICK_FRAME_SHOW_CHAT; path: string | null };

export type SidekickFrameHostMessage =
  | SidekickFrameSeed
  | { type: typeof SIDEKICK_FRAME_SIGN_OUT }
  | SidekickFrameFrontTab
  | SidekickFrameShowChat;

/**
 * An Easy Rider extension, still installed while Sidekick waits for its
 * signing keys (operator ruling 45), speaks the same contract under its old
 * type prefix (runtime/src/canon/legacy-names.ts). The page reads both
 * families from any host it trusts, and answers each host in the one it
 * understands: that extension drops every type it does not know, so a message
 * in the new family alone would leave it waiting for a page that never seems
 * to speak. Which host it is, the page knows before either side says a word:
 * the extension loads the panel naming its surface (`isLegacySidekickHost`).
 *
 * `type` in this build's family, as the host that frames this page reads it.
 */
export function sidekickFrameMessageType(type: string, legacyHost: boolean): string {
  if (!legacyHost) return type;
  for (const [legacy, current] of Object.entries(LEGACY_SIDEKICK_FRAME_MESSAGE_PREFIXES)) {
    if (type.startsWith(current)) return `${legacy}${type.slice(current.length)}`;
  }
  return type;
}

/** Post `message` to the host that frames this page, in the family that host reads. */
export function postToSidekickHost(
  parent: { postMessage(message: unknown, targetOrigin: string): void },
  message: { type: string } & Record<string, unknown>,
  legacyHost: boolean,
): void {
  parent.postMessage({ ...message, type: sidekickFrameMessageType(message.type, legacyHost) }, "*");
}

/** True when this document is the side panel inside another document. */
export function isFramedSidekickPanel(
  presentation: Presentation,
  win: { parent: unknown; self: unknown } = window,
): boolean {
  return presentation.sidebar && win.parent !== win.self;
}

/** Ask the extension that frames this panel to close its side panel. */
export function sidekickRequestFrameClose(
  win: { parent: { postMessage(message: unknown, targetOrigin: string): void } } = window,
  legacyHost = false,
): void {
  postToSidekickHost(win.parent, { type: SIDEKICK_FRAME_CLOSE_PANEL }, legacyHost);
}

/**
 * The Sidekick extensions, by origin. A Chromium extension's id is fixed by the
 * signing key in its manifest (browser/chromium/src/manifest.config.ts in the
 * Sidekick repository), so the origin is stable across installs and updates. A
 * Firefox or Safari build gets its own entry when it exists.
 *
 * A COPY, and the only one left. `runtime/src/infra/sidekick-extension-ids.ts`
 * owns the list and is the one file to edit; this copy exists because `ui` is
 * its own package with its own bundle and its own Docker build context, which
 * a runtime import broke once already (v0.3.169, TS2307 on a file that
 * resolved fine in a checkout). Change the owner and run
 * `node scripts/sync-sidekick-extension-ids.mjs` to bring this into step; the
 * parity test below fails if you forget, because a page that trusts a
 * different set from the one `frame-ancestors` admits cannot sign in and says
 * nothing about why.
 */
export const SIDEKICK_EXTENSION_ORIGINS: readonly string[] = ["chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb", "chrome-extension://ecdpgfpopkcokiccodcgangjmopnppnp", "chrome-extension://flnabefpklgfgenlnjgkibgiieliholn"];

/** One of the Sidekick extensions, and nothing else: not another extension, not
 *  a web origin, not the `null` origin an opaque document reports. */
export function isSidekickExtensionOrigin(origin: string): boolean {
  return SIDEKICK_EXTENSION_ORIGINS.includes(origin);
}

function isHostMessage(data: unknown): data is SidekickFrameHostMessage {
  if (!data || typeof data !== "object") return false;
  const message = data as { type?: unknown; url?: unknown; bootstrapToken?: unknown };
  if (message.type === SIDEKICK_FRAME_SIGN_OUT) return true;
  if (message.type === SIDEKICK_FRAME_SHOW_CHAT) {
    const path = (data as SidekickFrameShowChat).path;
    // A path of our own making or nothing. A string from the host that does
    // not look like one of this app's routes is not something to navigate to.
    return path === null || (typeof path === "string" && path.startsWith("/") && path.length <= 512);
  }
  if (message.type === SIDEKICK_FRAME_FRONT_TAB) {
    const site = (data as SidekickFrameFrontTab).site;
    if (site === null) return true;
    return (
      Boolean(site) &&
      typeof site === "object" &&
      typeof site.host === "string" &&
      typeof site.title === "string"
    );
  }
  return (
    message.type === SIDEKICK_FRAME_SIGN_IN &&
    typeof message.url === "string" &&
    message.url.length > 0 &&
    typeof message.bootstrapToken === "string" &&
    message.bootstrapToken.length > 0
  );
}

/**
 * The host's message, or null for anything else that arrives on `message`:
 * a message from any window but the parent, a parent that is not an
 * extension, or a shape the contract does not name. A message in the old
 * family comes back in this build's, so nothing past here knows the old types.
 */
export function readHostMessage(
  event: { source: unknown; origin: string; data: unknown },
  parent: unknown,
): SidekickFrameHostMessage | null {
  if (event.source !== parent) return null;
  if (!isSidekickExtensionOrigin(event.origin)) return null;
  const data = withCurrentType(event.data);
  return isHostMessage(data) ? data : null;
}

/** `data` with an old-family type read as its current one; anything else as it is. */
function withCurrentType(data: unknown): unknown {
  if (!data || typeof data !== "object") return data;
  const type = (data as { type?: unknown }).type;
  if (typeof type !== "string") return data;
  const current = normalizeLegacySidekickFrameMessageType(type);
  return current === type ? data : { ...(data as Record<string, unknown>), type: current };
}

/**
 * Whether the page should ask its host for credentials: it has none, or the
 * gateway wants the device approved, which for a browser client means the
 * credentials it had are stale (SetupGate, PairingRequiredFallback).
 */
export function sidekickFrameNeedsSignIn(status: ConnectionStatus, configured: boolean): boolean {
  return !configured || status === "pairing-required";
}

/**
 * The gateway a seed may name: one of the instance's own hosts, over a socket
 * scheme. Those are the page's host, and the gateway host the instance itself
 * publishes on its status endpoint (`/api/auth/gateway-status`), which on a
 * tenant is a different host from the site's. A seed that points anywhere
 * else is refused whole, bootstrap included, rather than taken with the URL
 * corrected, because a host that sends a foreign gateway is not the host this
 * page should be pairing for.
 */
export function isOwnGateway(seedUrl: string, ownHosts: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(normaliseUrl(seedUrl));
  } catch {
    return false;
  }
  if (url.protocol !== "wss:" && url.protocol !== "ws:") return false;
  const host = url.host.toLowerCase();
  return ownHosts.some((own) => own.trim().toLowerCase() === host);
}

/** The host of the gateway URL an instance publishes, or null when it did not. */
export function gatewayHostOf(gatewayUrl: string | undefined | null): string | null {
  if (!gatewayUrl?.trim()) return null;
  try {
    return new URL(normaliseUrl(gatewayUrl)).host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * The stored gateway settings with the host's seed on top, or null for a seed
 * that names another gateway. Merged rather than replaced, as the companion's
 * seed script does: a device token the page has already banked stays, and the
 * bootstrap only matters if the gateway refuses it (client.ts presents the
 * device token first).
 */
export function seededGatewayConfig(
  current: GatewayConfig,
  seed: SidekickFrameSeed,
  ownHosts: readonly string[],
): GatewayConfig | null {
  if (!isOwnGateway(seed.url, ownHosts)) return null;
  return { ...current, url: normaliseUrl(seed.url), bootstrapToken: seed.bootstrapToken };
}
