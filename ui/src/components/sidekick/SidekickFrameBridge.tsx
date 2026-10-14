import { useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { usePresentation, usePresentationSearch } from "@/contexts/PresentationContext";
import { isLegacySidekickHost } from "@/lib/presentation";
import { setSidekickFrontTab } from "@/lib/sidekick-frontTab";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import type { GatewayClient } from "@/gateway/client";
import { clearAllDeviceTokens, loadOrCreateDeviceIdentity } from "@/gateway/device-identity";
import { defaultConfig, getPlayerOneAuthUrl, isConfigured, loadConfig, saveConfig } from "@/gateway/settings";
import { createPlayerOneAuthApi } from "@/gateway/playerOneAuthApi";
import {
  SIDEKICK_FRAME_NEEDS_SIGN_IN,
  SIDEKICK_FRAME_SIGN_IN,
  SIDEKICK_FRAME_SIGNED_IN,
  gatewayHostOf,
  isFramedSidekickPanel,
  postToSidekickHost,
  readHostMessage,
  SIDEKICK_FRAME_CHAT_HERE,
  SIDEKICK_FRAME_FRONT_TAB,
  SIDEKICK_FRAME_SHOW_CHAT,
  sidekickFrameNeedsSignIn,
  seededGatewayConfig,
  type SidekickFrameSeed,
} from "@/lib/sidekick-frame";

/**
 * The page's half of the sign-in handshake with the extension that frames it
 * (lib/sidekick-frame.ts). Mounted above SetupGate, so it is there while the
 * login form is what the gate would show; renders nothing.
 *
 * Asks once per document: a host that answers reloads the page with the seed
 * in place, and a host that does not has its own reasons (it shows its own
 * form). Asking again on every status flap would have the host minting a
 * token per flap.
 */
export function SidekickFrameBridge({ parentWindow }: { parentWindow?: Window } = {}) {
  const presentation = usePresentation();
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const parent = parentWindow ?? window.parent;
  const framed = isFramedSidekickPanel(presentation, { parent, self: window });
  // An Easy Rider extension reads only its own message family
  // (lib/sidekick-frame.ts, sidekickFrameMessageType).
  const legacyHost = isLegacySidekickHost(usePresentationSearch());
  const asked = useRef(false);
  const location = useLocation();
  const navigate = useNavigate();

  useEffect(() => {
    if (!framed) return;
    // The host's origin is not known to this page (an extension page sends no
    // referrer), and neither message carries anything worth keeping from a
    // parent that is not the host: the gateway's frame-ancestors decides who
    // may be one.
    if (status === "connected") {
      asked.current = false;
      postToSidekickHost(parent, { type: SIDEKICK_FRAME_SIGNED_IN }, legacyHost);
      return;
    }
    if (asked.current || !sidekickFrameNeedsSignIn(status, isConfigured())) return;
    asked.current = true;
    postToSidekickHost(parent, { type: SIDEKICK_FRAME_NEEDS_SIGN_IN }, legacyHost);
  }, [framed, parent, status, legacyHost]);

  /**
   * Tell the host which chat this is, so it can file it against the tab.
   *
   * Only the path travels, and only while framed. A host that is not an
   * extension of ours never receives it: `parent.postMessage` goes to "*" as
   * the other two do, and the path carries nothing private -- it is the
   * address of a chat, not its contents.
   */
  const locationRef = useRef(location.pathname);
  useEffect(() => {
    locationRef.current = location.pathname;
    if (!framed) return;
    postToSidekickHost(parent, { type: SIDEKICK_FRAME_CHAT_HERE, path: location.pathname }, legacyHost);
  }, [framed, parent, location.pathname, legacyHost]);

  useEffect(() => {
    if (!framed) return;
    const onMessage = (event: MessageEvent) => {
      const message = readHostMessage(event, parent);
      if (!message) return;
      if (message.type === SIDEKICK_FRAME_SIGN_IN) {
        void acceptSeed(message);
        return;
      }
      if (message.type === SIDEKICK_FRAME_FRONT_TAB) {
        // Kept, not sent: the presence hook carries it on its own refresh.
        setSidekickFrontTab(message.site);
        return;
      }
      if (message.type === SIDEKICK_FRAME_SHOW_CHAT) {
        // The person moved to another browser tab. A path means that tab had a
        // chat of its own; null means this browser has not seen it, and the
        // right answer there is to stay put rather than follow the tab they
        // came from.
        if (message.path && message.path !== locationRef.current) navigate(message.path);
        return;
      }
      void endOwnDevice(gateway);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [framed, gateway, parent]);

  return null;
}

/**
 * Store a seed that names one of this instance's own gateway hosts, and
 * reload. The hosts are the page's own and the one the instance publishes on
 * its status endpoint, which on a tenant is the gateway's separate host. A
 * seed for another gateway is dropped whole (lib/sidekick-frame.ts,
 * isOwnGateway); the page stays as it is, and the host sees no reload and
 * shows its own form in time.
 */
async function acceptSeed(seed: SidekickFrameSeed): Promise<void> {
  const ownHosts = [window.location.host];
  const published = gatewayHostOf((await createPlayerOneAuthApi(getPlayerOneAuthUrl(), () => "").gatewayStatus()).gatewayUrl);
  if (published) ownHosts.push(published);
  const seeded = seededGatewayConfig(loadConfig(), seed, ownHosts);
  if (!seeded) return;
  saveConfig(seeded);
  // A new document reads the seed the way it reads any stored settings
  // (store.ts, tryInitialConnect); the companion reloads for the same reason.
  window.location.reload();
}

/**
 * The host is signing out of the instance: this page's device goes with it,
 * revoked at the gateway while the connection can still ask, so no stale row
 * is left on the Devices page (PLAN.md, sign out "forgets the pairing on both
 * sides"). Then the local credentials, as the site's own sign out does.
 */
async function endOwnDevice(gateway: GatewayClient): Promise<void> {
  try {
    const { deviceId } = await loadOrCreateDeviceIdentity();
    await gateway.request("device.token.revoke", { deviceId, role: "operator" });
    await gateway.request("device.pair.remove", { deviceId });
  } catch {
    // Best effort: the gateway may already have cut the connection.
  }
  saveConfig({ ...defaultConfig });
  clearAllDeviceTokens();
  gateway.disconnect();
}
