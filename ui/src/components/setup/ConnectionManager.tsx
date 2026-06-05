import { useEffect, useRef, useState } from "react";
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
export function ConnectionManager() {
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

  // State buffering, kept out of the UI: a 500ms buffer absorbs early bounces
  // (connecting/error flaps) so the panel doesn't jump, and once shown it stays
  // put until a real reconnection -- it is never torn down by a transient blip.
  const phase = useStablePhase(rawPhase, recovered);
  if (!phase) return null;

  // Affordances: an in-progress first connect gets an immediate Cancel back to
  // the login form; a dropped/verifying connection relies on the escalation
  // "Sign in again" escape that appears a few seconds in. Both clear the saved
  // gateway so SetupGate falls back to the form.
  const onCancel = phase === "connecting" ? () => cancelToLogin(gateway) : undefined;
  const onEscape = phase === "connecting" ? undefined : escapeToLogin;

  return (
    <GatewayModal phase={phase} error={displayError} onCancel={onCancel} onEscape={onEscape} />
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
