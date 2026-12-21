import { useEffect, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { PlayerOneLoader } from "@/components/PlayerOneLoader";
import { PlayerOneInlineMark } from "@/components/PlayerOneInlineMark";
import { isSelfHostedInstall } from "@/lib/self-hosted";
import {
  ErrorInfoBox,
  getErrorInfo,
  resolveInstanceUnavailable,
  SELF_HOSTED_INSTANCE_UNAVAILABLE,
} from "./setupErrors";

// ---------------------------------------------------------------------------
// Phases — the single set of connection states the manager animates between.
// ---------------------------------------------------------------------------

export type ConnectionPhase =
  | "connecting" // first attempt / post-login handshake
  | "reconnecting" // an established connection dropped, auto-retrying
  | "verifying" // connected, probing readiness ("Checking runtime")
  | "error"; // errored, retrying with the instance-unavailable detail

interface PhaseCopy {
  title: string;
  subtitle: string;
}

const PHASE_COPY: Record<ConnectionPhase, PhaseCopy> = {
  connecting: { title: "Connecting", subtitle: "Establishing connection…" },
  reconnecting: { title: "Reconnecting", subtitle: "This will happen automatically." },
  verifying: { title: "Checking runtime", subtitle: "Verifying connection…" },
  error: { title: "Establishing connection", subtitle: "This is done automatically." },
};

// ---------------------------------------------------------------------------
// Transitions — kept deliberately separate from the manager so richer presets
// (a rotating 3D surface, a morph, etc.) can be plugged in later per phase
// without touching any connection logic. The card is remounted on phase change
// (keyed by phase) so the entry animation replays on every transition.
// ---------------------------------------------------------------------------

export interface PhaseTransition {
  /** Classes applied to the card wrapper as it enters a phase. */
  enter: string;
}

// Default entry: a bounce in with a slight twist (overshoot scale + rotate),
// defined as a keyframe in tailwind.config.ts.
const DEFAULT_TRANSITION: PhaseTransition = {
  enter: "animate-gateway-bounce-twist",
};

const PHASE_TRANSITIONS: Record<ConnectionPhase, PhaseTransition> = {
  connecting: DEFAULT_TRANSITION,
  reconnecting: DEFAULT_TRANSITION,
  verifying: DEFAULT_TRANSITION,
  // The error card carries more weight, so it rises in rather than zooming.
  error: { enter: "animate-in fade-in slide-in-from-bottom-2 duration-500" },
};

// ---------------------------------------------------------------------------
// Escalation — start simple, then reveal more the longer a phase persists.
//   stage 0: just the loader / title
//   stage 1 (~5s): reveal the escape ("Sign in again") affordance
//   stage 2 (~15s): reveal the "this can take a while" detail box
// ---------------------------------------------------------------------------

const STAGE_THRESHOLDS_MS = [5_000, 15_000];

function useElapsedStage(resetKey: unknown): number {
  const [stage, setStage] = useState(0);
  useEffect(() => {
    setStage(0);
    const timers = STAGE_THRESHOLDS_MS.map((ms, i) =>
      setTimeout(() => setStage((s) => (s > i ? s : i + 1)), ms),
    );
    return () => timers.forEach(clearTimeout);
  }, [resetKey]);
  return stage;
}

// ---------------------------------------------------------------------------
// The modal
// ---------------------------------------------------------------------------

interface GatewayModalProps {
  phase: ConnectionPhase;
  /** Present for the error phase (and lingered through retry flaps). */
  error?: unknown;
  /** First-time connect: a Cancel button back to the login form. */
  onCancel?: () => void;
  /** Stuck/reconnect escape — wipes the saved runtime and reloads to login. */
  onEscape?: () => void;
  /** Hide the blocking card while leaving the current page available to read. */
  onDismiss?: () => void;
  escapeLabel?: string;
  /** Override pre-connection self-hosted detection (defaults to `isSelfHostedInstall()`). */
  selfHosted?: boolean;
}

export function GatewayModal({
  phase,
  error,
  onCancel,
  onEscape,
  onDismiss,
  escapeLabel = "Sign in again",
  selfHosted,
}: GatewayModalProps) {
  const stage = useElapsedStage(phase);
  const copy = PHASE_COPY[phase];
  const isError = phase === "error";
  const resolvedSelfHosted = selfHosted ?? isSelfHostedInstall();

  // Escape appears a few seconds in (the reconnect "Login again" behaviour,
  // generalised into an escalation reveal). The slow-connect detail box only
  // makes sense while we're still waiting, not on the error card which already
  // shows its own detail.
  const showEscape = !!onEscape && stage >= 1;
  const showSlowNote = !isError && stage >= 2;

  // The single contextual detail box (error detail, or the "this can take a
  // while" note once we've been waiting). Null collapses the Reveal to 0 height.
  const detailInfo = isError
    ? getErrorInfo(error, { selfHosted: resolvedSelfHosted })
    : showSlowNote
      ? resolveInstanceUnavailable(resolvedSelfHosted)
      : null;
  const detail = detailInfo ? (
    <ErrorInfoBox info={detailInfo} tone={isError ? "error" : "info"} />
  ) : null;
  // While the self-hosted "Can't reach Arc's server" notice shows, drop the
  // "This is done automatically." subtitle so the notice carries the full story.
  const showSubtitle = detailInfo !== SELF_HOSTED_INSTANCE_UNAVAILABLE;

  // The card mounts ONCE per connection episode and stays put while the
  // underlying state churns (a reconnect loop flaps statuses every couple of
  // seconds). The bounce-twist entry therefore plays a single time -- there is
  // deliberately no `key={phase}`, which previously remounted and re-animated
  // the whole card on every check. Only the body crossfades, and only when it
  // crosses the error boundary (a change the user should actually see).
  return (
    // z-[10000]: the connection overlay sits above EVERYTHING -- every modal,
    // the site-assist chat (z-40) and its usage dropdowns (z-[600]), the dev
    // debug bar (z-[9999]). When the runtime is unreachable nothing else is
    // usable, so nothing may paint over it. Rendered near the App root, so it
    // competes in the root stacking context.
    <div className="fixed inset-0 z-[10000] flex items-center justify-center bg-background/80 backdrop-blur-sm p-4">
      <div className={`w-full max-w-md text-center ${PHASE_TRANSITIONS[phase].enter}`}>
        <div className="bg-card border border-border rounded-2xl p-8 space-y-6 shadow-xl transition-all duration-500">
          {/* Brand mark fills its own tile: no ring, no border, lifted by
              shadow-surface. Inline, not an <img>: this modal is on screen
              precisely when the gateway is unreachable, and the UI is served by
              that same gateway, so a fetched asset is guaranteed to fail here.
              17.1875% is the artwork's 88/512 corner; corner-shape round keeps
              the global squircle from changing it, so the shadow hugs it. */}
          <div className="flex justify-center">
            <PlayerOneInlineMark
              plain
              label="Player One"
              className="h-16 w-16 rounded-[17.1875%] [corner-shape:round] shadow-surface"
            />
          </div>

          {/* Title + subtitle -- updated in place; no remount, no blink */}
          <div>
            <h2 className="text-lg font-semibold tracking-tight text-foreground">{copy.title}</h2>
            {showSubtitle && (
              <p className="text-sm text-muted-foreground mt-1">{copy.subtitle}</p>
            )}
          </div>

          {/* Body */}
          <div>
            {/* One brand spinner, consistent across every state -- no gray wheel */}
            <div className="flex items-center justify-center">
              <PlayerOneLoader size={22} label={copy.title} />
            </div>
            {/* Contextual detail. Reveal animates the card's HEIGHT (grid
                rows 0fr -> 1fr) so the modal visibly grows as it appears. */}
            <Reveal show={!!detail}>
              <div className="pt-4">{detail}</div>
            </Reveal>
          </div>

          {/* Footer affordances */}
          {(onCancel || onDismiss || onEscape) && (
            <div>
              {onDismiss && (
                <Button
                  type="button"
                  variant="outline"
                  size="lg"
                  onClick={onDismiss}
                  className="w-full"
                >
                  Continue reading
                </Button>
              )}
              {onCancel && (
                <div className={onDismiss ? "pt-3" : ""}>
                  <Button
                    type="button"
                    variant="outline"
                    size="lg"
                    onClick={onCancel}
                    className="w-full"
                  >
                    Cancel
                  </Button>
                </div>
              )}
              {onEscape && (
                <Reveal show={showEscape}>
                  <div className={onCancel || onDismiss ? "pt-3" : ""}>
                    <Button
                      type="button"
                      variant="link"
                      size="lg"
                      onClick={onEscape}
                      className="w-full text-muted-foreground hover:text-foreground"
                    >
                      {escapeLabel}
                    </Button>
                  </div>
                </Reveal>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Reveals children with a visible size transition: the wrapper animates its
 * grid row from 0fr to 1fr, so the parent card grows/shrinks smoothly to fit
 * (plain height:auto can't be transitioned). Content crossfades alongside.
 */
function Reveal({ show, children }: { show: boolean; children: ReactNode }) {
  return (
    <div
      className="grid transition-[grid-template-rows] duration-500 ease-out"
      style={{ gridTemplateRows: show ? "1fr" : "0fr" }}
    >
      <div
        className={`min-h-0 overflow-hidden transition-opacity duration-500 ${
          show ? "opacity-100" : "opacity-0"
        }`}
      >
        {children}
      </div>
    </div>
  );
}
