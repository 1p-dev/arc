import { useEffect, useRef, useState, type ReactNode } from "react";
import { TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { OfflineReadingModeContext } from "@/contexts/OfflineReadingModeContext";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { isConfigured, loadConfig } from "@/gateway/settings";
import { useReadiness } from "./OnboardingGate";
import { GatewayModal, type ConnectionPhase } from "./GatewayModal";

/**
 * The single, persistent overlay that owns every transient connection state —
 * connecting, reconnecting, verifying (readiness probe) and error. It sits
 * above the gates so it can animate continuously between phases without
 * remounting, and it centralises the reconnect logic (retry-every-2s while we
 * hold saved credentials) that used to live in SetupGate's ConnectingScreen.
 *
 * Returns null whenever the app should be interactive instead — i.e. when the
 * gates are showing the login form, provider setup, or the app itself.
 */
export function ConnectionManager({ children }: { children?: ReactNode }) {
  const gateway = useGateway();
  const { status, error } = useGatewayStatus();
  const { loading, hasModels } = useReadiness();

  const configured = isConfigured();
  const handshaking =
    status === "connecting" ||
    status === "challenge" ||
    status === "authenticating" ||
    status === "reconnecting";

  // Keep the last error on screen across the error → retry → error flap so the
  // card doesn't blink between "Connection failed" and "Reconnecting".
  const lastErrorRef = useRef<string | null>(null);
  if (error) lastErrorRef.current = error;
  if (status === "connected") lastErrorRef.current = null;
  const displayError =
    error ?? (configured && handshaking ? lastErrorRef.current : null);

  // Centralised reconnect: while we hold saved creds and the socket has
  // errored, retry every 2s. The gateway's own backoff drives "reconnecting".
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (status === "error" && configured) {
      retryTimer.current = setTimeout(() => gateway.connect(loadConfig()), 2_000);
    }
    return () => {
      if (retryTimer.current) clearTimeout(retryTimer.current);
    };
  }, [status, configured, gateway]);

  // Monotonic: once we've ever connected this session, a drop is a *re*connect.
  // This is what keeps the waiting card's title stable -- it can't flip-flop
  // between "Connecting" and "Reconnecting" as the socket flaps every 2s.
  const everConnectedRef = useRef(false);
  if (status === "connected") everConnectedRef.current = true;

  const rawPhase = derivePhase({
    status,
    configured,
    handshaking,
    displayError,
    loading,
    hasModels,
    everConnected: everConnectedRef.current,
  });

  // Genuine recovery: connected AND the readiness probe has resolved. Only this
  // dismisses the panel -- everything else holds it (see useStablePhase).
  const recovered = status === "connected" && !loading && hasModels !== null;

  // Only a page that has already reached the usable app can be revealed behind
  // the connection card. Initial connection/setup still needs the blocking
  // surface because there is no useful page underneath it yet.
  const appWasReadyRef = useRef(false);
  if (recovered) appWasReadyRef.current = true;

  // Dismissal lasts for one outage only. Reset during render on genuine
  // recovery so a later outage shows its warning card without a stale frame.
  const [overlayDismissed, setOverlayDismissed] = useState(false);
  if (recovered && overlayDismissed) setOverlayDismissed(false);

  // State buffering, kept out of the UI: a 500ms buffer absorbs early bounces
  // (connecting/error flaps) so the panel doesn't jump, and once shown it stays
  // put until a real reconnection -- it is never torn down by a transient blip.
  const phase = useStablePhase(rawPhase, recovered);
  const activePhase = recovered ? null : phase;
  const offlineReadingMode =
    activePhase !== null && overlayDismissed && appWasReadyRef.current;
  useGatewayDowntimeToast(offlineReadingMode);

  // Affordances: an in-progress first connect gets an immediate Cancel back to
  // the login form; a dropped/verifying connection relies on the escalation
  // "Sign in again" escape that appears a few seconds in. A page that was
  // previously usable can also hide the card immediately and keep reading;
  // the persistent toast then carries the unavailable state until recovery.
  const onCancel = activePhase === "connecting" ? () => cancelToLogin(gateway) : undefined;
  const onEscape =
    activePhase !== null && activePhase !== "connecting" ? escapeToLogin : undefined;
  const onDismiss =
    activePhase !== null && appWasReadyRef.current
      ? () => setOverlayDismissed(true)
      : undefined;

  let connectionSurface: ReactNode = null;
  if (activePhase !== null) {
    connectionSurface = overlayDismissed ? (
      <OfflineViewportFrame />
    ) : (
      <GatewayModal
        phase={activePhase}
        error={displayError}
        onCancel={onCancel}
        onEscape={onEscape}
        onDismiss={onDismiss}
      />
    );
  }

  return (
    <OfflineReadingModeContext.Provider value={offlineReadingMode}>
      {children}
      {connectionSurface}
    </OfflineReadingModeContext.Provider>
  );
}

const GATEWAY_DOWNTIME_TOAST = "gateway-downtime";

/** Visual-only outage warning that leaves the revealed page fully interactive. */
function OfflineViewportFrame() {
  return (
    <div
      aria-hidden="true"
      data-testid="offline-viewport-frame"
      className="pointer-events-none fixed inset-0 z-[10000] border-[12px] border-destructive"
    />
  );
}

/** Keep one non-dismissible warning visible while the blocking card is hidden. */
function useGatewayDowntimeToast(show: boolean): void {
  useEffect(() => {
    if (!show) {
      toast.dismiss(GATEWAY_DOWNTIME_TOAST);
      return;
    }

    toast.custom(() => <GatewayDowntimeToast />, {
      id: GATEWAY_DOWNTIME_TOAST,
      duration: Number.POSITIVE_INFINITY,
      dismissible: false,
      unstyled: true,
      classNames: {
        toast: "!border-0 !bg-transparent !p-0 !shadow-none",
      },
    });
  }, [show]);

  useEffect(
    () => () => {
      toast.dismiss(GATEWAY_DOWNTIME_TOAST);
    },
    [],
  );
}

function GatewayDowntimeToast() {
  return (
    <div
      role="alert"
      className="flex w-[min(360px,86vw)] items-start gap-3 rounded-lg border border-border bg-background p-4 shadow-lg shadow-black/10 dark:shadow-black/30"
    >
      <TriangleAlert
        aria-hidden="true"
        className="mt-0.5 h-5 w-5 shrink-0 text-amber-500"
      />
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium text-foreground">Easy is currently offline</div>
        <div className="mt-0.5 text-sm text-muted-foreground">
          You can read this page, but links and actions will not work until Easy is back online.
        </div>
      </div>
    </div>
  );
}

// How long a raw phase must settle before it reaches the UI. Long enough to
// swallow the connect/error flaps in the first moments of an outage.
const BUFFER_MS = 500;

/**
 * Turns the churny raw phase into a stable one for the UI:
 *  - a change is committed only after it has held for {@link BUFFER_MS} (so
 *    early bounces never make the panel jump around), and
 *  - once a phase is shown it is *held* until `recovered` is true -- a transient
 *    null/blip never tears the panel down. It stays until we genuinely
 *    reconnect, no matter what.
 */
function useStablePhase(raw: ConnectionPhase | null, recovered: boolean): ConnectionPhase | null {
  const [phase, setPhase] = useState<ConnectionPhase | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    if (recovered) {
      setPhase(null); // genuinely back -> dismiss immediately
      return;
    }
    if (raw) {
      timer.current = setTimeout(() => setPhase(raw), BUFFER_MS);
    }
    // raw === null but not recovered -> sticky: keep whatever is showing.
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [raw, recovered]);

  return phase;
}

function derivePhase(s: {
  status: string;
  configured: boolean;
  handshaking: boolean;
  displayError: string | null;
  loading: boolean;
  hasModels: boolean | null;
  everConnected: boolean;
}): ConnectionPhase | null {
  // Connected: only the readiness probe can keep a card up ("verifying").
  if (s.status === "connected") {
    return s.loading || s.hasModels === null ? "verifying" : null;
  }
  // A lingering error (incl. through retry flaps) wins over the raw status.
  if (s.displayError) return "error";
  // All the churny "trying to connect" statuses -- connecting / reconnecting /
  // challenge / authenticating, and the brief "disconnected" between retries --
  // collapse to ONE stable waiting phase. The only thing that distinguishes the
  // copy is whether we'd ever connected, which is monotonic, so the card cannot
  // flip-flop while the socket retries.
  const waiting = s.handshaking || (s.status === "disconnected" && s.configured);
  if (waiting) return s.everConnected ? "reconnecting" : "connecting";
  // disconnected/error without creds, or pairing-required → the gates own it.
  return null;
}

/** Clear the saved gateway so isConfigured() flips false -> SetupGate shows the
 *  form. Used by Cancel; no reload, so the form appears instantly. */
function cancelToLogin(gateway: ReturnType<typeof useGateway>) {
  try {
    localStorage.removeItem("oc:gateway");
  } catch {
    /* ignore */
  }
  gateway.disconnect();
}

/** Heavier escape for a stuck reconnect: wipe the saved gateway and reload. */
function escapeToLogin() {
  try {
    localStorage.removeItem("oc:gateway");
  } catch {
    /* ignore */
  }
  window.location.reload();
}
