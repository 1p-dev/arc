import { Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, Plug2, RefreshCw, SkipForward, X } from "lucide-react";
import { GatewayContext } from "@/gateway/store";
import { useGatewayStatus } from "@/gateway/hooks";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { loadSessionIndexEntry } from "@/gateway/sessionIndexReadCache";
import { createChatKickoffSessionKey } from "@/lib/chatKickoff";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { assignInitialSessionProject, DEFAULT_PROJECT_ID } from "@/monitors/projects";

const ChatArtifactWorkspace = lazyWithRetry(
  () => import("@/components/chat-artifacts/ChatArtifactWorkspace"),
);
const ProvidersSection = lazyWithRetry(() =>
  import("@/components/settings/ProvidersSection").then((module) => ({
    default: module.ProvidersSection,
  })),
);

// ---------------------------------------------------------------------------
// UpdateGate -- blocks the app until the platform-update walkthrough is done.
//
// Runs after BootstrapGate (onboarding must already be complete). Polls the
// update.status RPC -- the gate itself is boot-time in the plugin; this UI
// only reads persistent state (update-db.json) and renders a full-page chat
// with the main agent when an update is pending.
//
// The walkthrough runs in the canonical session the runtime records against the
// target version, so a reload resumes the operator's existing thread rather than
// opening an empty chat that then reads as a rival walkthrough and offers to
// take over itself. Each release gets its own session; the previous one stays in
// history.
//
// The chat path runs the main-update skill, which records every terminal result
// before releasing the gate. Operators can also explicitly skip the update;
// update.skip first leaves a durable instruction at the top of main's AGENTS.md
// and then records the deferred outcome.
//
// The top bar carries a "Manage providers" button that opens the same modal
// the Settings page uses (list + add + remove + re-auth). Operators sometimes
// hit the gate before realising a credential has lapsed; this lets them fix
// that without leaving the walkthrough.
//
// Dismissal is operator-driven. Once the gate has shown for this session, a
// `pending: true → false` transition does NOT immediately unmount the
// walkthrough. Instead it renders a "You're up to date" completion screen
// with a Continue button. This protects against concurrent sessions clearing
// the gate mid-walkthrough (a sibling tab finishing first would otherwise
// yank the chat away from a still-working operator), and against the agent's
// final wrap-up messages being cut off the instant clear_update lands.
// ---------------------------------------------------------------------------

interface UpdateStatus {
  pending: boolean;
  lastVersion: string | null;
  currentVersion: string;
  clearedReason: string | null;
  clearedOutcome?: "complete" | "partial" | "operator-deferred" | null;
  disabledReason: string | null;
  /** The one conversation that owns this release's walkthrough, minted and
   *  persisted server-side against the target version. Mounting it means a
   *  reload resumes the operator's actual thread instead of opening an empty
   *  chat that then looks like a second walkthrough. Null when the mint failed
   *  or the runtime predates it — we fall back to a per-load key. */
  walkthroughSessionKey?: string | null;
  /** Fresh walkthrough lock (another conversation is mid-walkthrough), or
   *  null. Staleness is computed server-side: a quiet/crashed walkthrough
   *  stops reporting here by itself, so this screen can never stick. */
  inProgress?: { sessionKey: string; startedAt: string; lastSeenAt: string } | null;
  /** Isolated server-side fixture exposed only when the dev fake provider is enabled. */
  devPreview?: boolean;
}

const POLL_INTERVAL_MS = 4000;

const WALKTHROUGH_MESSAGE = "The platform has been updated -- please walk me through the release notes.";
// Explicit operator-driven takeover: the main-update skill answers this by
// claiming the walkthrough lock with force and continuing idempotently.
const TAKEOVER_MESSAGE = "The update walkthrough in my other window isn't finishing -- please take over and run the update here.";

/**
 * Router note (#616's sibling). None of the screens below open a router of
 * their own. Four of them used to, and every one was a nesting: `UpdateGate`
 * has exactly one home, `App.tsx:133`, inside the app's router opened fourteen
 * lines above it — so on react-router 6 each of those branches hit the
 * `You cannot render a <Router> inside another <Router>` invariant and took
 * the tree down. During a version roll, which is the only time this gate
 * renders.
 *
 * Three of the four wrappers were never needed at all: the in-progress and
 * completion screens use no router hooks, and neither does the providers
 * section they open. The fourth, in `UpdateChat`, was needed for a real
 * reason — `ChatArtifactWorkspace` calls `useNavigate` and `useSearchParams`
 * at its top level — and the app's router now supplies it, which is also the
 * better answer: a `navigate()` from a private router moved a history nothing
 * else was listening to.
 */
export function UpdateGate({ children }: { children: ReactNode }) {
  const gw = useContext(GatewayContext);
  const { status } = useGatewayStatus();
  const [probeDone, setProbeDone] = useState(false);
  const [pending, setPending] = useState(false);
  const [snapshot, setSnapshot] = useState<UpdateStatus | null>(null);
  // Once the gate has been shown to the operator, we hold it visible (either
  // as the live walkthrough or as the completion screen) until the operator
  // explicitly dismisses. Prevents a concurrent-session clear_update from
  // yanking the chat away mid-walkthrough.
  const [hasShownGate, setHasShownGate] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  // startedHere: THIS tab mounted the walkthrough chat, so it keeps showing
  // it even once update.status starts reporting the lock (held by our own
  // embedded session). A tab that arrives to find a walkthrough already
  // running elsewhere gets the waiting screen instead of auto-starting a
  // second one (the double-run observed live on 2026-07-06). The canonical
  // session key identifies our own walkthrough across reloads; this latch is
  // what still covers the case where the server could not mint one.
  const [startedHere, setStartedHere] = useState(false);
  // takeover: the operator explicitly clicked "Continue here instead" on the
  // waiting screen — mount the chat with the takeover message.
  const [takeover, setTakeover] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const [skipDialogOpen, setSkipDialogOpen] = useState(false);
  const [skipError, setSkipError] = useState<string | null>(null);
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Preview hack: force the gate to render without a real pending update, so the
  // walkthrough UI can be eyeballed. Drives the same render path as a real
  // pending update; never touches server state (this browser's view only).
  const [forcedSnapshot, setForcedSnapshot] = useState<UpdateStatus | null>(null);

  const pollOnce = useCallback(async () => {
    try {
      const res = await gw.request("update.status", {});
      if (res.ok) {
        const payload = res.payload as UpdateStatus;
        setSnapshot(payload);
        setPending(!!payload.pending);
      }
    } catch {
      // RPC may fail transiently during reconnect -- keep last known state.
    } finally {
      setProbeDone(true);
    }
  }, [gw]);

  const skipUpdate = useCallback(async () => {
    setReleasing(true);
    setSkipError(null);
    try {
      if (forcedSnapshot) {
        setForcedSnapshot({
          ...forcedSnapshot,
          pending: false,
          clearedReason: "preview-operator-skipped",
          clearedOutcome: "operator-deferred",
        });
        setSkipDialogOpen(false);
        return;
      }
      const res = await gw.request("update.skip", {});
      if (!res.ok) {
        const message = (res as { error?: { message?: string }; payload?: { message?: string } }).error?.message
          ?? (res as { payload?: { message?: string } }).payload?.message
          ?? "Player One could not save the update reminder. Please try again.";
        setSkipError(message);
        return;
      }
      setSkipDialogOpen(false);
      setDismissed(true);
    } catch {
      setSkipError("Player One could not save the update reminder. Please try again.");
    } finally {
      setReleasing(false);
    }
  }, [forcedSnapshot, gw]);

  const openSkipDialog = useCallback(() => {
    setSkipError(null);
    setSkipDialogOpen(true);
  }, []);

  useEffect(() => {
    if (status !== "connected") return;
    void pollOnce();
  }, [status, pollOnce]);

  // Latch hasShownGate the first time we see pending=true. This is the flag
  // that keeps the completion screen visible even after clear_update lands
  // — without it, the gate would unmount on the next poll and the operator
  // would lose context.
  useEffect(() => {
    if (pending) setHasShownGate(true);
  }, [pending]);

  // The lock is held by the canonical walkthrough session — i.e. by the very
  // chat this gate mounts. That is us, not "another window", so a reload must
  // resume it rather than offering a takeover of our own conversation.
  const lockIsCanonicalSession =
    !!snapshot?.inProgress &&
    !!snapshot?.walkthroughSessionKey &&
    snapshot.inProgress.sessionKey === snapshot.walkthroughSessionKey;

  // A genuinely different conversation is mid-walkthrough (e.g. the operator
  // asked main to run the update from a normal chat) and this tab didn't start
  // one. Server-side freshness means a dead walkthrough drops out of
  // update.status by itself, flipping this back to false within the poll.
  const inProgressElsewhere =
    pending && !!snapshot?.inProgress && !lockIsCanonicalSession && !startedHere && !takeover;

  // Latch startedHere the moment this tab is the one mounting the chat —
  // i.e. pending with no foreign walkthrough running. From then on our own
  // embedded session's lock never demotes this tab to the waiting screen.
  useEffect(() => {
    if (pending && !inProgressElsewhere) setStartedHere(true);
  }, [pending, inProgressElsewhere]);

  // Poll while the chat is visible so we pick up the skill's completion
  // (update-db.json bumped). Stop polling when cleared.
  useEffect(() => {
    if (!pending) {
      if (pollTimer.current) {
        clearTimeout(pollTimer.current);
        pollTimer.current = null;
      }
      return;
    }
    const loop = () => {
      pollTimer.current = setTimeout(async () => {
        await pollOnce();
        if (pending) loop();
      }, POLL_INTERVAL_MS);
    };
    loop();
    return () => {
      if (pollTimer.current) {
        clearTimeout(pollTimer.current);
        pollTimer.current = null;
      }
    };
  }, [pending, pollOnce]);

  // Expose the preview hack on window. From the browser console:
  //   __forceUpdateGate()                    -> 0.3.52 -> 0.3.53
  //   __forceUpdateGate("1.0.0", "1.1.0")    -> custom versions
  //   __clearUpdateGate()                    -> hide it again
  useEffect(() => {
    const w = window as unknown as {
      __forceUpdateGate?: (from?: string, to?: string) => void;
      __clearUpdateGate?: () => void;
    };
    w.__forceUpdateGate = (from = "0.3.52", to = "0.3.53") => {
      setForcedSnapshot({
        pending: true,
        lastVersion: from,
        currentVersion: to,
        clearedReason: null,
        disabledReason: null,
      });
    };
    w.__clearUpdateGate = () => {
      setForcedSnapshot(null);
    };
    return () => {
      delete w.__forceUpdateGate;
      delete w.__clearUpdateGate;
    };
  }, []);

  // Preview hack short-circuit: render the live walkthrough regardless of the
  // real probe/pending state.
  if (forcedSnapshot) {
    if (!forcedSnapshot.pending) {
      return (
        <UpdateCompleteScreen
          snapshot={forcedSnapshot}
          onDismiss={() => setForcedSnapshot(null)}
        />
      );
    }
    return (
      <>
        <UpdateChat snapshot={forcedSnapshot} onSkip={openSkipDialog} />
        <SkipUpdateDialog
          open={skipDialogOpen}
          from={forcedSnapshot.lastVersion ?? "?"}
          to={forcedSnapshot.currentVersion}
          error={skipError}
          skipping={releasing}
          onOpenChange={setSkipDialogOpen}
          onConfirm={skipUpdate}
        />
      </>
    );
  }

  if (!probeDone) {
    return <>{children}</>;
  }

  // Operator has acknowledged the completion screen — reveal the app.
  if (dismissed) {
    return <>{children}</>;
  }

  // A walkthrough is already running in another window/chat — wait instead
  // of auto-starting a second one. The operator can explicitly pull it here.
  if (inProgressElsewhere) {
    return (
      <>
        <UpdateInProgressScreen
          snapshot={snapshot}
          onTakeover={() => setTakeover(true)}
          onSkip={openSkipDialog}
        />
        <SkipUpdateDialog
          open={skipDialogOpen}
          from={snapshot?.lastVersion ?? "?"}
          to={snapshot?.currentVersion ?? "?"}
          error={skipError}
          skipping={releasing}
          onOpenChange={setSkipDialogOpen}
          onConfirm={skipUpdate}
        />
      </>
    );
  }

  // Live walkthrough — the gate is rendered and the chat is active.
  if (pending) {
    return (
      <>
        <UpdateChat
          snapshot={snapshot}
          autoSendMessage={takeover ? TAKEOVER_MESSAGE : WALKTHROUGH_MESSAGE}
          onSkip={openSkipDialog}
        />
        <SkipUpdateDialog
          open={skipDialogOpen}
          from={snapshot?.lastVersion ?? "?"}
          to={snapshot?.currentVersion ?? "?"}
          error={skipError}
          skipping={releasing}
          onOpenChange={setSkipDialogOpen}
          onConfirm={skipUpdate}
        />
      </>
    );
  }

  // Gate was shown earlier (latched via hasShownGate) but pending has now
  // flipped false. Show the "you're up to date" completion screen rather
  // than immediately revealing children, so the operator gets a clean
  // hand-off instead of having the chat yanked away.
  if (hasShownGate) {
    return (
      <UpdateCompleteScreen
        snapshot={snapshot}
        onDismiss={() => setDismissed(true)}
      />
    );
  }

  // First-load and never pending — pass through.
  return <>{children}</>;
}

function UpdateChat({
  snapshot,
  autoSendMessage = WALKTHROUGH_MESSAGE,
  onSkip,
}: {
  snapshot: UpdateStatus | null;
  autoSendMessage?: string;
  onSkip?: () => void;
}) {
  const gw = useContext(GatewayContext);
  const [providersOpen, setProvidersOpen] = useState(false);
  // The canonical session for this release, so a reload lands back in the
  // walkthrough already in progress. Captured once: the key ships in the same
  // update.status payload that made the gate pending, and a mid-life change
  // would remount the chat under the operator. A per-load key is the fallback
  // for an older runtime or a failed mint (the pre-canonical behaviour).
  const [sessionKey] = useState(
    () => snapshot?.walkthroughSessionKey ?? createChatKickoffSessionKey("main"),
  );
  const [preparationAttempt, setPreparationAttempt] = useState(0);
  const [sessionState, setSessionState] = useState<"preparing" | "ready" | "error">(
    snapshot?.devPreview ? "ready" : "preparing",
  );
  const from = snapshot?.lastVersion ?? "?";
  const to = snapshot?.currentVersion ?? "?";

  // onlyWhenEmpty is what makes the canonical session resumable: the kickoff
  // fires once, on the genuinely empty session, and a later reload of the same
  // conversation loads its history instead of asking for the walkthrough again.
  // Memoised because a fresh object identity between arming and firing would
  // cancel the auto-send timer (see AgentRuntimeProvider's consumed-ref note).
  const autoSend = useMemo(
    () =>
      snapshot?.devPreview
        ? undefined
        : { text: autoSendMessage, displayText: autoSendMessage, onlyWhenEmpty: true as const },
    [autoSendMessage, snapshot?.devPreview],
  );

  // Update walkthroughs are system-wide maintenance conversations. Prepare a
  // fixed session in Default Project before mounting the chat so its automatic
  // first message cannot race the operator's currently selected Project.
  //
  // Resuming the canonical session skips the assignment: a session that already
  // exists was stamped when it was created, and assignInitial deliberately
  // refuses a started session, so re-issuing it would strand the operator on the
  // preparation error screen instead of returning them to their walkthrough.
  useEffect(() => {
    if (snapshot?.devPreview) {
      setSessionState("ready");
      return;
    }
    let cancelled = false;
    setSessionState("preparing");
    void loadSessionIndexEntry(gw, sessionKey)
      .catch(() => null)
      .then((entry) => (entry ? null : assignInitialSessionProject(gw, sessionKey, DEFAULT_PROJECT_ID)))
      .then(
        () => {
          if (!cancelled) setSessionState("ready");
        },
        () => {
          if (!cancelled) setSessionState("error");
        },
      );
    return () => {
      cancelled = true;
    };
  }, [gw, preparationAttempt, sessionKey, snapshot?.devPreview]);

  // No router here: the workspace below needs one (useNavigate,
  // useSearchParams), and it gets the app's. See the note on UpdateGate.
  return (
    <div className="fixed inset-0 bg-background z-50 flex flex-col">
      <UpdateBanner
        from={from}
        to={to}
        onManageProviders={() => setProvidersOpen(true)}
        onSkip={onSkip}
      />
      {sessionState === "ready" ? (
        <Suspense fallback={null}>
          <ChatArtifactWorkspace
            agentName="main"
            sessionKey={sessionKey}
            autoSendMessage={autoSend}
            placeholder="Type a message..."
            centerOnEmpty
            hideAttachments
            hideVoiceCall
            welcomeMessage={
              <div className="w-full max-w-[795px] mx-auto px-3 pb-4 text-center">
                <h2 className="text-lg font-semibold text-foreground">
                  Let&apos;s get you up to date
                </h2>
                <p className="text-sm text-muted-foreground mt-1 flex items-center justify-center gap-2 flex-wrap">
                  <span>A new version of Player One is ready.</span>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-primary/10 text-primary text-xs font-semibold tabular-nums">
                    {from} <span aria-hidden="true">→</span> {to}
                  </span>
                </p>
              </div>
            }
          />
        </Suspense>
      ) : (
        <UpdateSessionPreparation
          failed={sessionState === "error"}
          onRetry={() => setPreparationAttempt((attempt) => attempt + 1)}
        />
      )}
      {providersOpen && (
        <ManageProvidersModal onClose={() => setProvidersOpen(false)} />
      )}
    </div>
  );
}

function UpdateSessionPreparation({
  failed,
  onRetry,
}: {
  failed: boolean;
  onRetry: () => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-4">
      <div className="max-w-sm text-center">
        {failed ? (
          <>
            <p className="text-sm font-medium text-foreground">
              Player One could not prepare the update conversation in Default Project.
            </p>
            <button
              type="button"
              onClick={onRetry}
              className="mt-4 inline-flex items-center justify-center rounded-full border border-border px-4 py-2 text-sm font-semibold text-foreground transition-colors hover:bg-accent"
            >
              Try again
            </button>
          </>
        ) : (
          <>
            <RefreshCw className="mx-auto h-6 w-6 animate-spin text-primary [animation-duration:2.5s]" />
            <p className="mt-3 text-sm text-muted-foreground">
              Preparing the update conversation...
            </p>
          </>
        )}
      </div>
    </div>
  );
}

function UpdateBanner({
  from,
  to,
  onManageProviders,
  onSkip,
}: {
  from: string;
  to: string;
  onManageProviders: () => void;
  onSkip?: () => void;
}) {
  return (
    // Red alert header with white writing keeps the pending update visible
    // without making site access conditional on finishing it now.
    <div className="border-b border-red-700 bg-red-600 px-4 py-3 shrink-0">
      <div className="max-w-3xl mx-auto flex flex-wrap items-center gap-3">
        <RefreshCw className="w-5 h-5 text-white shrink-0" />
        <div className="min-w-0 flex-1">
          <p className="text-base font-semibold text-white flex items-center gap-2 flex-wrap">
            <span>Required update</span>
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white/20 text-white text-xs font-semibold tabular-nums">
              {from} <span aria-hidden="true">→</span> {to}
            </span>
          </p>
          <p className="text-sm text-white/90">
            Follow the walkthrough now to complete the required update.
          </p>
        </div>
        <button
          type="button"
          onClick={onManageProviders}
          className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-xl border border-white/40 bg-transparent text-white hover:bg-white/10 transition-colors"
        >
          <Plug2 className="w-3.5 h-3.5" />
          <span>Manage providers</span>
        </button>
        {onSkip && (
          <button
            type="button"
            onClick={onSkip}
            className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-xl bg-white text-red-700 hover:bg-white/90 disabled:opacity-60 transition-colors"
          >
            <SkipForward className="w-3.5 h-3.5" />
            <span>Skip update</span>
          </button>
        )}
      </div>
    </div>
  );
}

function UpdateInProgressScreen({
  snapshot,
  onTakeover,
  onSkip,
}: {
  snapshot: UpdateStatus | null;
  onTakeover: () => void;
  onSkip: () => void;
}) {
  const [providersOpen, setProvidersOpen] = useState(false);
  const to = snapshot?.currentVersion ?? "the latest version";
  return (
    <>
      <div className="fixed inset-0 bg-background z-50 flex items-center justify-center px-4">
        <div className="w-full max-w-md text-center">
          <div className="bg-card border border-border rounded-2xl p-8 space-y-5 shadow-sm">
            <div className="flex justify-center">
              <div className="w-14 h-14 rounded-full bg-primary/10 flex items-center justify-center">
                <RefreshCw className="w-7 h-7 text-primary animate-spin [animation-duration:2.5s]" />
              </div>
            </div>
            <div>
              <h2 className="text-lg font-semibold text-foreground">
                Update in progress
              </h2>
              <p className="text-sm text-muted-foreground mt-2">
                The update to{" "}
                <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-primary/10 text-primary text-xs font-semibold tabular-nums align-middle">
                  {to}
                </span>{" "}
                is already being walked through in another window or chat. This
                screen will refresh by itself when it&apos;s done.
              </p>
            </div>
            <div className="space-y-2">
              <button
                type="button"
                onClick={onTakeover}
                className="w-full inline-flex items-center justify-center gap-1.5 px-4 py-2 text-sm font-semibold rounded-full border border-border bg-transparent text-foreground hover:bg-accent transition-colors"
              >
                Continue here instead
              </button>
              <p className="mt-2 text-xs text-muted-foreground">
                Use this if the other window is closed or stuck.
              </p>
              <div className="grid grid-cols-1 gap-2 pt-2 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => setProvidersOpen(true)}
                  className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-full border border-border px-4 py-2 text-sm font-semibold text-foreground transition-colors hover:bg-accent"
                >
                  <Plug2 className="h-4 w-4" />
                  Manage providers
                </button>
                <button
                  type="button"
                  onClick={onSkip}
                  className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-full bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90"
                >
                  <SkipForward className="h-4 w-4" />
                  Skip update
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
      {providersOpen && (
        <ManageProvidersModal onClose={() => setProvidersOpen(false)} />
      )}
    </>
  );
}

function UpdateCompleteScreen({
  snapshot,
  onDismiss,
}: {
  snapshot: UpdateStatus | null;
  onDismiss: () => void;
}) {
  const [providersOpen, setProvidersOpen] = useState(false);
  const to = snapshot?.currentVersion ?? "the latest version";
  const needsFollowUp = snapshot?.clearedOutcome === "partial" || snapshot?.clearedOutcome === "operator-deferred";
  return (
    <div className="fixed inset-0 bg-background z-50 flex items-center justify-center px-4">
      <div className="w-full max-w-md text-center">
        <div className="bg-card border border-border rounded-2xl p-8 space-y-5 shadow-sm">
          <div className="flex justify-center">
            <div className="w-14 h-14 rounded-full bg-primary/10 flex items-center justify-center">
              <CheckCircle2 className="w-7 h-7 text-primary" />
            </div>
          </div>
          <div>
            <h2 className="text-lg font-semibold text-foreground">
              {/* A plain apostrophe: this is a JS string, not JSX text, so an
                  HTML entity here would render verbatim rather than decode. */}
              {needsFollowUp ? "Player One is ready to use" : "You're up to date"}
            </h2>
            {needsFollowUp ? (
              <p className="text-sm text-muted-foreground mt-2">
                Any remaining update work has been recorded for follow-up.
              </p>
            ) : (
              <p className="text-sm text-muted-foreground mt-2 flex items-center justify-center gap-2 flex-wrap">
                <span>Player One is now on</span>
                <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-primary/10 text-primary text-xs font-semibold tabular-nums">
                  {to}
                </span>
              </p>
            )}
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <button
              type="button"
              onClick={() => setProvidersOpen(true)}
              className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-full border border-border px-4 py-2 text-sm font-semibold text-foreground transition-colors hover:bg-accent"
            >
              <Plug2 className="h-4 w-4" />
              Manage providers
            </button>
            <button
              type="button"
              onClick={onDismiss}
              className="inline-flex min-h-11 items-center justify-center rounded-full bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90"
            >
              Continue
            </button>
          </div>
        </div>
      </div>
      {providersOpen && (
        <ManageProvidersModal onClose={() => setProvidersOpen(false)} />
      )}
    </div>
  );
}

function SkipUpdateDialog({
  open,
  from,
  to,
  error,
  skipping,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  from: string;
  to: string;
  error: string | null;
  skipping: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!skipping) onOpenChange(next); }}>
      <AlertDialogContent className="max-w-lg">
        <AlertDialogHeader>
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-500/10 text-amber-600 dark:text-amber-400">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <div className="min-w-0 space-y-1">
              <AlertDialogTitle>Skip this update?</AlertDialogTitle>
              <AlertDialogDescription>
                Skipping may leave Player One partly updated and cause serious system problems.
              </AlertDialogDescription>
            </div>
          </div>
        </AlertDialogHeader>
        <p className="text-sm text-muted-foreground">
          Your main agent will be told to resume <span className="font-semibold tabular-nums text-foreground">{from}</span> <span aria-hidden="true">→</span> <span className="font-semibold tabular-nums text-foreground">{to}</span> as soon as possible.
        </p>
        {error && (
          <p role="alert" className="text-sm font-medium text-destructive">
            {error}
          </p>
        )}
        <AlertDialogFooter className="gap-1 sm:gap-2 sm:space-x-0">
          <button
            type="button"
            disabled={skipping}
            onClick={onConfirm}
            className="inline-flex min-h-11 items-center justify-center gap-1.5 px-2 text-xs font-medium text-muted-foreground underline-offset-4 transition-colors hover:text-destructive hover:underline disabled:pointer-events-none disabled:opacity-60"
          >
            {skipping ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : null}
            Skip update
          </button>
          <button
            type="button"
            disabled={skipping}
            onClick={() => onOpenChange(false)}
            className="inline-flex min-h-11 items-center justify-center rounded-full bg-primary px-5 py-2 text-sm font-semibold text-primary-foreground shadow-sm transition-colors hover:bg-primary/90 disabled:opacity-60"
          >
            Keep updating
          </button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function ManageProvidersModal({ onClose }: { onClose: () => void }) {
  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="bg-card border border-border rounded-xl w-full max-w-2xl mx-4 shadow-lg max-h-[90vh] flex flex-col">
        <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-border shrink-0">
          <h3 className="text-base font-semibold text-foreground">
            Manage providers
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="px-6 py-5 overflow-y-auto">
          <Suspense fallback={null}>
            <ProvidersSection embedded />
          </Suspense>
        </div>
      </div>
    </div>
  );
}
