/**
 * `/admin/routers/:instanceId`: operator launch page for the isolated
 * CLIProxyAPI Management UI (A-1128-06 Step 4), mirroring `ReadonlyCopyOpen.tsx`.
 *
 * Calls `routers.panel.signin` on the operator's authenticated connection and
 * replaces the current top-level navigation with the minted one-time-code URL
 * on the dedicated router origin (`PLAYER_ONE_ROUTER_URL`).
 */

import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Server } from "lucide-react";
import { EmptyState } from "@/components/EmptyState";
import { Button } from "@/components/ui/button";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { mintRouterPanelSignin, ROUTER_INSTANCE_ID_RE } from "@/gateway/routerPanelApi";
import { useDelayedTrue } from "@/hooks/useDelayedTrue";

export default function RouterPanelOpen() {
  const { instanceId = "" } = useParams();
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const validId = ROUTER_INSTANCE_ID_RE.test(instanceId);
  const [errorMessage, setErrorMessage] = useState<string | null>(
    validId ? null : "Invalid router instance identifier.",
  );
  const slow = useDelayedTrue(!errorMessage, 300);

  useEffect(() => {
    if (!validId || status !== "connected") return;
    let live = true;
    mintRouterPanelSignin(gateway, instanceId)
      .then((result) => {
        if (!live) return;
        window.location.replace(result.url);
      })
      .catch((err) => {
        if (!live) return;
        setErrorMessage(
          err instanceof Error && err.message
            ? err.message
            : "This router management panel is not available.",
        );
      });
    return () => {
      live = false;
    };
  }, [gateway, instanceId, status, validId]);

  return (
    <main
      data-router-panel-open
      className="flex min-h-[100dvh] flex-col items-center justify-center gap-4 bg-background px-4 text-foreground"
    >
      {errorMessage ? (
        <>
          <EmptyState
            icon={Server}
            title="Router management panel unavailable"
            description={errorMessage}
          />
          <Button asChild variant="secondary" size="sm">
            <Link to="/admin/accounts">Back to Accounts</Link>
          </Button>
        </>
      ) : slow ? (
        <p className="text-sm text-muted-foreground">Opening the router management panel…</p>
      ) : null}
    </main>
  );
}
