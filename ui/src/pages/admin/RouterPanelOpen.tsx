/**
 * `/admin/routers/:instanceId`: operator launch page for the isolated
 * CLIProxyAPI Management UI (A-1128-06 Step 4), mirroring `ReadonlyCopyOpen.tsx`.
 *
 * Calls `routers.panel.signin` on the operator's authenticated connection and
 * replaces the current top-level navigation with the minted one-time-code URL
 * on the dedicated router origin. When the built-in panel is off on this
 * installation, it offers the router's own Management Center instead, in one
 * plain line (no setup steps or env names).
 */

import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Server } from "lucide-react";
import { EmptyState } from "@/components/EmptyState";
import { Button } from "@/components/ui/button";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import {
  getRouterPanelStatus,
  isRouterManagementLink,
  mintRouterPanelSignin,
  ROUTER_INSTANCE_ID_RE,
} from "@/gateway/routerPanelApi";
import { useDelayedTrue } from "@/hooks/useDelayedTrue";

export default function RouterPanelOpen() {
  const { instanceId = "" } = useParams();
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const validId = ROUTER_INSTANCE_ID_RE.test(instanceId);
  const [errorMessage, setErrorMessage] = useState<string | null>(
    validId ? null : "Invalid router instance identifier.",
  );
  const [directHref, setDirectHref] = useState<string | null>(null);
  const slow = useDelayedTrue(!errorMessage && !directHref, 300);

  useEffect(() => {
    // A new instance starts clean: no fallback link or error left from the previous one.
    setDirectHref(null);
    setErrorMessage(validId ? null : "Invalid router instance identifier.");
    if (!validId || status !== "connected") return;
    let live = true;
    mintRouterPanelSignin(gateway, instanceId)
      .then((result) => {
        if (!live) return;
        window.location.replace(result.url);
      })
      .catch(async (err) => {
        // The built-in panel is off here: offer the router's own Management Center rather than an error.
        const panel = await getRouterPanelStatus(gateway, instanceId).catch(() => null);
        if (!live) return;
        const direct = panel?.links?.management;
        if (panel?.reason === "router_origin_not_configured" && isRouterManagementLink(direct, "")) {
          setDirectHref(direct);
          return;
        }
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
      {directHref ? (
        <>
          <EmptyState
            icon={Server}
            title="Router management"
            description="This opens the router's own management page."
          />
          <Button asChild size="sm">
            <a href={directHref} rel="noopener noreferrer" data-router-link="management" data-router-link-via="direct">
              Open management
            </a>
          </Button>
        </>
      ) : errorMessage ? (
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
