import { useEffect, useRef } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";

/** Surfaces the gateway's `surface.presence` RPC accepts from the UI. */
export type PresenceSurface = "webchat" | "site-assist";

const REFRESH_INTERVAL_MS = 60_000;

/**
 * Report this viewer on a session while mounted, so the agent's standing
 * `[Active surfaces: ...]` prompt line stays true (the gateway unions these
 * dynamic viewers with the session's birth channel -- see
 * plugin/src/surface-presence.ts).
 *
 * Contract with the gateway: attach on mount (and on every reconnect --
 * presence is in-memory server-side, so a gateway restart forgets us),
 * refresh on a slow timer while open, detach on unmount. A missed detach
 * (crashed tab) expires server-side five minutes after the last refresh.
 * All calls are fire-and-forget: presence must never break the chat.
 */
export function useSurfacePresence(
  sessionKey: string | undefined,
  surface: PresenceSurface | null,
): void {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const connected = status === "connected";
  // One identity per mount: two tabs (or chat view + assist panel) on the
  // same session are distinct viewers.
  const instanceIdRef = useRef<string | null>(null);
  if (instanceIdRef.current === null) instanceIdRef.current = crypto.randomUUID();

  useEffect(() => {
    if (!sessionKey || !surface || !connected) return;
    const instanceId = instanceIdRef.current;
    const send = (event: "attach" | "refresh" | "detach") => {
      gateway
        .request("surface.presence", { sessionKey, surface, instanceId, event })
        .catch(() => {
          /* disconnected or older gateway without the method -- self-heals on refresh */
        });
    };
    send("attach");
    const timer = window.setInterval(() => send("refresh"), REFRESH_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
      send("detach");
    };
  }, [gateway, sessionKey, surface, connected]);
}
