import { useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { usePresentation } from "@/contexts/PresentationContext";
import { setRiderFrontTab } from "@/lib/rider-frontTab";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import type { GatewayClient } from "@/gateway/client";
import { clearAllDeviceTokens, loadOrCreateDeviceIdentity } from "@/gateway/device-identity";
import { defaultConfig, getEasyAuthUrl, isConfigured, loadConfig, saveConfig } from "@/gateway/settings";
import { createEasyAuthApi } from "@/gateway/easyAuthApi";
import {
  RIDER_FRAME_NEEDS_SIGN_IN,
  RIDER_FRAME_SIGN_IN,
  RIDER_FRAME_SIGNED_IN,
  gatewayHostOf,
  isFramedRiderPanel,
  readHostMessage,
  RIDER_FRAME_CHAT_HERE,
  RIDER_FRAME_FRONT_TAB,
  RIDER_FRAME_SHOW_CHAT,
  riderFrameNeedsSignIn,
  seededGatewayConfig,
  type RiderFrameSeed,
} from "@/lib/rider-frame";

/**
 * The page's half of the sign-in handshake with the extension that frames it
 * (lib/rider-frame.ts). Mounted above SetupGate, so it is there while the
 * login form is what the gate would show; renders nothing.
 *
 * Asks once per document: a host that answers reloads the page with the seed
 * in place, and a host that does not has its own reasons (it shows its own
 * form). Asking again on every status flap would have the host minting a
 * token per flap.
 */
export function RiderFrameBridge({ parentWindow }: { parentWindow?: Window } = {}) {
  const presentation = usePresentation();
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const parent = parentWindow ?? window.parent;
  const framed = isFramedRiderPanel(presentation, { parent, self: window });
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
      parent.postMessage({ type: RIDER_FRAME_SIGNED_IN }, "*");
      return;
    }
    if (asked.current || !riderFrameNeedsSignIn(status, isConfigured())) return;
    asked.current = true;
    parent.postMessage({ type: RIDER_FRAME_NEEDS_SIGN_IN }, "*");
  }, [framed, parent, status]);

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
    parent.postMessage({ type: RIDER_FRAME_CHAT_HERE, path: location.pathname }, "*");
  }, [framed, parent, location.pathname]);

  useEffect(() => {
    if (!framed) return;
    const onMessage = (event: MessageEvent) => {
      const message = readHostMessage(event, parent);
      if (!message) return;
      if (message.type === RIDER_FRAME_SIGN_IN) {
        void acceptSeed(message);
        return;
      }
      if (message.type === RIDER_FRAME_FRONT_TAB) {
        // Kept, not sent: the presence hook carries it on its own refresh.
        setRiderFrontTab(message.site);
        return;
      }
      if (message.type === RIDER_FRAME_SHOW_CHAT) {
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
 * seed for another gateway is dropped whole (lib/rider-frame.ts,
 * isOwnGateway); the page stays as it is, and the host sees no reload and
 * shows its own form in time.
 */
async function acceptSeed(seed: RiderFrameSeed): Promise<void> {
  const ownHosts = [window.location.host];
  const published = gatewayHostOf((await createEasyAuthApi(getEasyAuthUrl(), () => "").gatewayStatus()).gatewayUrl);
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
