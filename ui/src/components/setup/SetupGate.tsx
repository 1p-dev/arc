import { forgetTypingWhenSignedOut } from "@/lib/forget-typing";
import { useEffect, useState, type ReactNode } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { isConfigured, loadConfig, saveConfig } from "@/gateway/settings";
import { clearAllDeviceTokens } from "@/gateway/device-identity";
import { clearFileDrafts } from "@/lib/file-tab-drafts";
import { SetupForm } from "./SetupForm";

/**
 * The login form. Whoever signs in next may be someone else, so the unsaved file edits kept in this browser tab go
 * once it shows: every sign-out, and a session that ran out, ends here.
 */
function LoginForm({ initialError }: { initialError: string | null }) {
  useEffect(() => clearFileDrafts(), []);
  return <SetupForm initialError={initialError} />;
}

/**
 * Pairing-required fallback. The web UI authenticates through the Player One auth API, which
 * mints bootstrap tokens that the runtime auto-approves -- there is no manual
 * pairing step for a browser. If we land in pairing-required anyway (stale
 * credentials or an expired bootstrap token), drop the stale gateway/device
 * creds, stop the retry loop, and show the login form. A fresh login re-mints a
 * bootstrap token and the device pairs.
 */
function PairingRequiredFallback() {
  const gateway = useGateway();
  useEffect(() => {
    clearAllDeviceTokens();
    const cfg = loadConfig();
    saveConfig({ ...cfg, token: "", bootstrapToken: "" });
    gateway.disconnect();
  }, [gateway]);
  return <LoginForm initialError={null} />;
}

/**
 * Connection/auth gate. It no longer renders any connection *status* cards --
 * the ConnectionManager overlay owns connecting / reconnecting / verifying /
 * error and animates between them. SetupGate only decides between:
 *   - rendering the app (connected, or kept mounted through a reconnect),
 *   - the pairing fallback,
 *   - the login form (not configured / login error),
 *   - or nothing, when the manager's overlay is covering a handshake/error.
 */
export function SetupGate({ children }: { children: ReactNode }) {
  const { status, error } = useGatewayStatus();

  // Monotonic: flips true on the first successful connection and never resets.
  // The app is mounted ONCE we've connected, then kept mounted through every
  // subsequent drop -- so a reconnect never tears down hooks/subscriptions
  // (avoiding the post-reconnect request stampede) and, just as importantly,
  // the app is NOT mounted before the first connect, so its data-loading
  // effects can't fire a flood of "Not connected" RPCs while the runtime is
  // still coming up. The decision no longer depends on the flapping status,
  // which also stops the background flickering between the app and blank.
  const [appMounted, setAppMounted] = useState(false);
  useEffect(() => {
    if (status === "connected") setAppMounted(true);
  }, [status]);

  // The person's own sign-out in this window; the browser's other windows hear of it (lib/forget-typing.ts).
  const configured = isConfigured();
  useEffect(() => {
    if (!configured) forgetTypingWhenSignedOut();
  }, [configured]);

  // Pairing required -- a web client re-logs in (no manual pairing step).
  if (status === "pairing-required") {
    return <PairingRequiredFallback />;
  }

  // Not configured (initial setup, or after logout/credential clear) -- show
  // the login form regardless of whether the app was previously mounted.
  if (!configured) {
    return <LoginForm initialError={status === "error" ? error : null} />;
  }

  // Connected, or previously connected and now riding out a drop: render the
  // app. The ConnectionManager overlay covers it during the drop.
  if (status === "connected" || appMounted) {
    return <>{children}</>;
  }

  // Configured but never connected yet (instance still coming up): render
  // nothing -- the ConnectionManager overlay shows the connecting card and
  // drives the retry loop. The app stays unmounted so it can't spam RPCs.
  return null;
}
