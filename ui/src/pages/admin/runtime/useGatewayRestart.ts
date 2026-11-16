import { useCallback, useEffect, useRef, useState } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";

/**
 * Drives the Runtime page's Restart runtime: fires `gateway.restart` and reports a `restarting` flag so the button can
 * say so and hold itself. The flag clears once the socket has dropped and reconnected (the restart round trip), with
 * a safety timeout in case the request never lands. Moved from `pages/Settings.tsx` with the page.
 */
export function useGatewayRestart() {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const [restarting, setRestarting] = useState(false);
  const sawDropRef = useRef(false);

  useEffect(() => {
    if (!restarting) return;
    if (status !== "connected") {
      sawDropRef.current = true;
    } else if (sawDropRef.current) {
      setRestarting(false);
      sawDropRef.current = false;
    }
  }, [status, restarting]);

  const restart = useCallback(() => {
    sawDropRef.current = false;
    setRestarting(true);
    gateway?.request("gateway.restart", {}).catch(() => {});
    // Safety net: if the runtime never actually drops (the request failed), don't leave the button spinning forever.
    window.setTimeout(() => setRestarting(false), 30_000);
  }, [gateway]);

  return { restarting, restart };
}
