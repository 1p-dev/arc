import { Suspense, useCallback, useContext, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { useInRouterContext, useLocation } from "react-router-dom";
import { AlertTriangle, Loader2, Radio, RefreshCw } from "lucide-react";
import { AddAiAccountButton } from "@/components/add-account/AddAccountFromChat";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { GatewayContext } from "@/gateway/store";
import { useGatewayStatus } from "@/gateway/hooks";
import { isRouterPanelPath, useReadiness } from "@/components/setup/OnboardingGate";
import { BootstrapOnboardedContext } from "@/contexts/BootstrapOnboardedContext";
import type { RunCompleteInfo } from "@/hooks/useChatSync";
import { parseTerminalModelFailure } from "@/lib/llm-error-classifier";
import { mapRawChatMessages, type RawChatMessage } from "@/lib/message-converter";
import { isCalmFreeTrialFailure } from "@/lib/no-answer/older";
import { safeAppPath } from "@/lib/safe-app-path";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { browserLanguage } from "@/components/BrowserLanguageHint";
import { browserTimeZone } from "@/lib/timezones";
import {
  KICKOFF_ROUTE_WAIT_MAX_ATTEMPTS,
  KICKOFF_ROUTE_WAIT_POLL_MS,
  KICKOFF_WAITING_MESSAGE,
  ONBOARDING_SESSION_KEY,
  ONBOARDING_SESSION_PATH,
} from "@/lib/onboardingSession";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";

const ChatArtifactWorkspace = lazyWithRetry(
  () => import("@/components/chat-artifacts/ChatArtifactWorkspace"),
);
const ProvidersSection = lazyWithRetry(() =>
  import("@/components/settings/ProvidersSection").then((module) => ({
    default: module.ProvidersSection,
  })),
);

type OnboardingStatusPayload = {
  onboarded?: boolean;
};

// ---------------------------------------------------------------------------
// BootstrapGate -- blocks the app until user onboarding is complete.
//
// After provider credentials are configured (OnboardingGate), this gate
// checks the server-side onboarding flag via onboarding.status. The server
// is authoritative; localStorage is only a render-fast hint so returning
// users skip a frame of "Starting up..." spinner. If the cached hint
// disagrees with the server, the cache is wiped and the gate engages.
// Once the gate is engaged it never re-reads the cache -- only the server
// can clear it.
// ---------------------------------------------------------------------------

const ONBOARDED_CACHE_KEY = "oc:onboarded";

function loadOnboardedHint(): boolean {
  try {
    return localStorage.getItem(ONBOARDED_CACHE_KEY) === "true";
  } catch { return false; }
}

function saveOnboardedHint(value: boolean): void {
  try {
    if (value) localStorage.setItem(ONBOARDED_CACHE_KEY, "true");
    else localStorage.removeItem(ONBOARDED_CACHE_KEY);
  } catch { /* best-effort */ }
}

type OnboardingKickoffPayload = {
  ensured?: boolean;
  reason?: string;
};

/**
 * Admin recovery/migration routes that must stay reachable before first-run
 * onboarding finishes (e.g. saving or revealing backup codes in Vault or
 * running a backup restore on a fresh Arc) without mounting BootstrapChat or
 * triggering `onboarding.kickoff`.
 */
// eslint-disable-next-line react-refresh/only-export-components -- shared route predicate tested directly
export function isBootstrapBypassPath(pathname: string): boolean {
  const normalized = pathname.replace(/\/+$/, "") || "/";
  return (
    normalized === "/admin/vault" ||
    normalized.startsWith("/admin/vault/") ||
    normalized === "/admin/backups" ||
    normalized.startsWith("/admin/backups/") ||
    isRouterPanelPath(normalized)
  );
}

const DEFAULT_KICKOFF_FAILED_ERROR =
  "The welcome greeting could not start. Check your provider settings or try again.";

const STOP_RE =
  /^(?:onboarding-kickoff|gateway-restart|abort|tool-guard|disk-safeguard|session-input-failed)$/;
const ERR_RE =
  /^(?:api-error|rate-limit|usage-limit|overloaded|billing|auth|timeout|context-overflow|transport|run-incomplete)$/;
const isTerminalSys = (m: RawChatMessage) =>
  Boolean(m.system && (STOP_RE.test(m.system.type) || ERR_RE.test(m.system.type)));
function latestKickoffIsCalmTrial(messages: readonly RawChatMessage[], runId?: string): boolean {
  const sys = [...messages].reverse().find(isTerminalSys)?.system;
  if (!sys || !ERR_RE.test(sys.type) || sys.data?.startRefused === true) return false;
  if (runId !== undefined && sys.data?.runId !== runId) return false;
  return isCalmFreeTrialFailure(parseTerminalModelFailure(sys.data?.modelFailure));
}

export function BootstrapGate({ children }: { children: ReactNode }) {
  const inRouter = useInRouterContext();
  if (inRouter) {
    return <BootstrapGateWithRouter>{children}</BootstrapGateWithRouter>;
  }
  const pathname = typeof window !== "undefined" ? window.location.pathname : "/";
  return <BootstrapGateInner pathname={pathname}>{children}</BootstrapGateInner>;
}

function BootstrapGateWithRouter({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return <BootstrapGateInner pathname={pathname}>{children}</BootstrapGateInner>;
}

function BootstrapGateInner({ children, pathname }: { children: ReactNode; pathname: string }) {
  const gw = useContext(GatewayContext);
  const { onboarded: readinessOnboarded, onboardingPending } = useReadiness();
  const helloOnboarded =
    typeof gw.snapshot?.onboarding?.onboarded === "boolean"
      ? gw.snapshot.onboarding.onboarded
      : null;

  // Prefer the authoritative hello-ok onboarding flag (or the parallel
  // ReadinessProvider probe) when already available so cold localStorage skips
  // the spinner and extra round-trip; otherwise seed from the localStorage hint
  // and let the live RPC override it.
  const [onboarded, setOnboarded] = useState<boolean | null>(() => {
    if (helloOnboarded !== null) return helloOnboarded;
    if (typeof readinessOnboarded === "boolean") return readinessOnboarded;
    return loadOnboardedHint() ? true : null;
  });
  const [onboardedConfirmed, setOnboardedConfirmed] = useState<boolean>(
    () => helloOnboarded === true || readinessOnboarded === true,
  );
  const checked = useRef(false);

  // One-shot check -- no reactive status subscription to avoid re-renders
  // during streaming. When hello-ok or ReadinessProvider's parallel probe
  // already supplied the server verdict, adopt it without a duplicate RPC;
  // otherwise poll onboarding.status until it succeeds.
  useEffect(() => {
    if (checked.current) return;
    if (helloOnboarded !== null) {
      checked.current = true;
      saveOnboardedHint(helloOnboarded);
      setOnboarded(helloOnboarded);
      setOnboardedConfirmed(helloOnboarded);
      return;
    }
    if (typeof readinessOnboarded === "boolean") {
      checked.current = true;
      saveOnboardedHint(readinessOnboarded);
      setOnboarded(readinessOnboarded);
      setOnboardedConfirmed(readinessOnboarded);
      return;
    }
    if (onboardingPending) {
      return;
    }
    let cancelled = false;

    const check = () => {
      gw.request("onboarding.status", {})
        .then((res) => {
          if (cancelled) return;
          checked.current = true;
          const payload = res.payload as OnboardingStatusPayload | undefined;
          const serverSaysOnboarded = !!(res.ok && payload?.onboarded);
          // Server is authoritative -- update both state and the cached hint.
          saveOnboardedHint(serverSaysOnboarded);
          setOnboarded(serverSaysOnboarded);
          setOnboardedConfirmed(serverSaysOnboarded);
        })
        .catch(() => {
          // Retry after a short delay -- runtime might still be starting.
          if (!cancelled) setTimeout(check, 500);
        });
    };
    check();

    return () => { cancelled = true; };
  }, [gw, helloOnboarded, readinessOnboarded, onboardingPending]);

  // Soft completion -- called when the bootstrap chat detects onboarding is
  // done. Drop the overlay and land on the homepage without a full reload:
  // the providers and live runtime connection above this gate stay mounted,
  // and the app (rendered as `children`, with its own router) mounts fresh.
  const handleOnboarded = useCallback((path?: string) => {
    saveOnboardedHint(true);
    // Honour the route the agent navigated to (its own session path, via
    // page.navigate). Set it before flipping so the app's router mounts there
    // -- resuming this chat in full-access mode, no reload, no reconnect. If no
    // path came through, leave the URL as-is (it's already this session).
    const target = safeAppPath(path);
    if (target) {
      try { window.history.replaceState(null, "", target); } catch { /* best-effort */ }
    }
    setOnboarded(true);
    setOnboardedConfirmed(true);
  }, []);

  // Pre-onboarding bypass routes (Vault & Backups) render the app directly
  // without mounting BootstrapChat or calling `onboarding.kickoff`.
  if (onboarded || isBootstrapBypassPath(pathname)) {
    return (
      <BootstrapOnboardedContext.Provider value={onboarded === true && onboardedConfirmed}>
        {children}
      </BootstrapOnboardedContext.Provider>
    );
  }

  // Still checking -- brief loading screen.
  if (onboarded === null) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background p-4">
        <div className="w-full max-w-md text-center">
          <div className="bg-card border border-border rounded-xl p-8 space-y-6">
            <div className="flex justify-center">
              <div className="w-16 h-16 rounded-lg bg-primary/10 flex items-center justify-center">
                <Radio className="w-8 h-8 text-primary" />
              </div>
            </div>
            <div>
              <h2 className="text-lg font-semibold text-foreground">
                Starting up
              </h2>
              <p className="text-sm text-muted-foreground mt-1">
                One moment&hellip;
              </p>
            </div>
            <div className="flex items-center justify-center">
              <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Not onboarded -- full-page bootstrap chat.
  return <BootstrapChat onOnboarded={handleOnboarded} />;
}

// ---------------------------------------------------------------------------
// Full-page onboarding chat -- no sidebar, no nav, auto-sends "hello".
// ---------------------------------------------------------------------------

/** Test route: renders the bootstrap chat inside the existing router (no gate check). */
export function TestBootstrapChat() {
  return (
    <div className="fixed inset-0 bg-background z-50 flex flex-col">
      <Suspense fallback={null}>
        <ChatArtifactWorkspace
          agentName="main"
          autoSendMessage="Hello, where do I begin?"
          placeholder="Type a message..."
          centerOnEmpty
          hideAttachments
          hideChatHeaderControls
          hideRightPanel
          hideTranscriptScrollbar
          hideSpeakBack
          hideVoiceCall
          topRight={<AddAiAccountButton />}
          welcomeMessage={
            <div className="w-full max-w-[795px] mx-auto px-3 pb-4 text-center">
              <h2 className="text-lg font-semibold text-foreground">
                Welcome to Arc
              </h2>
              <p className="text-sm text-muted-foreground mt-1">
                Let's get you set up. (TEST MODE)
              </p>
            </div>
          }
        />
      </Suspense>
    </div>
  );
}

function buildKickoffRequestParams(retry?: boolean): Record<string, unknown> {
  const languageHint = browserLanguage();
  const timezoneHint = browserTimeZone();
  return {
    ...(retry ? { retry: true } : {}),
    ...(languageHint ? { languageHint } : {}),
    ...(timezoneHint ? { timezoneHint } : {}),
  };
}

function BootstrapChat({ onOnboarded }: { onOnboarded: (path?: string) => void }) {
  const gw = useContext(GatewayContext);
  const { status } = useGatewayStatus();
  const sawDisconnect = useRef(false);
  const transitioned = useRef(false);
  const [providerError, setProviderError] = useState<string | null>(null);
  const [waitingForRoute, setWaitingForRoute] = useState(false);
  const [waitingExhausted, setWaitingExhausted] = useState(false);
  const [showModal, setShowModal] = useState(false);
  const startKickoffRef = useRef<((retry?: boolean) => void) | null>(null);

  // Ask the server to ensure the durable typed kickoff exists once. The server
  // inspects the fixed transcript and queue, holds with `waiting_for_route`
  // while a first provider save / discovery / plan check is still landing,
  // skips reloads after a failure (`reason: "failed"`), and retries failed runs
  // only when the operator clicks Try again. Both the initial mount and manual
  // Try again share this wait loop so retrying into `waiting_for_route` still
  // listens to `config.changed` and polls cleanly.
  useEffect(() => {
    let cancelled = false;
    let runId = 0;
    let settled = false;
    let inFlight = false;
    let pendingEventTrigger = false;
    let activeRetry = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    let rpcRetryCount = 0;
    let routeWaitAttempts = 0;
    let unsubConfig: (() => void) | undefined;

    const clearTimers = () => {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      if (waitTimer) {
        clearTimeout(waitTimer);
        waitTimer = undefined;
      }
    };

    const stopWaiting = () => {
      if (waitTimer) {
        clearTimeout(waitTimer);
        waitTimer = undefined;
      }
      if (unsubConfig) {
        unsubConfig();
        unsubConfig = undefined;
      }
    };

    const ensureConfigListener = () => {
      if (unsubConfig || typeof gw.on !== "function") return;
      unsubConfig = gw.on("config.changed", () => {
        if (cancelled || settled) return;
        if (inFlight) {
          pendingEventTrigger = true;
          return;
        }
        if (waitTimer) {
          clearTimeout(waitTimer);
          waitTimer = undefined;
        }
        ensureKickoff("event");
      });
    };

    const ensureKickoff = (trigger: "initial" | "poll" | "event" = "initial") => {
      if (cancelled || settled || inFlight) return;
      inFlight = true;
      pendingEventTrigger = false;
      const myRun = runId;

      gw.request("onboarding.kickoff", buildKickoffRequestParams(activeRetry))
        .then((response) => {
          if (cancelled || myRun !== runId) return;
          if (!response.ok) throw new Error("onboarding kickoff was not accepted");
          inFlight = false;
          rpcRetryCount = 0;
          const payload = response.payload as OnboardingKickoffPayload | undefined;
          if (payload?.ensured === false && payload.reason === "waiting_for_route") {
            setWaitingForRoute(true);
            ensureConfigListener();
            if (pendingEventTrigger) {
              pendingEventTrigger = false;
              ensureKickoff("event");
              return;
            }
            if (trigger !== "event") {
              routeWaitAttempts += 1;
            }
            if (routeWaitAttempts < KICKOFF_ROUTE_WAIT_MAX_ATTEMPTS) {
              setWaitingExhausted(false);
              waitTimer = setTimeout(() => {
                waitTimer = undefined;
                ensureKickoff("poll");
              }, KICKOFF_ROUTE_WAIT_POLL_MS);
            } else {
              setWaitingExhausted(true);
            }
            return;
          }
          settled = true;
          stopWaiting();
          setWaitingForRoute(false);
          setWaitingExhausted(false);
          if (payload?.ensured === false && payload.reason === "failed") {
            const fail = () => {
              if (cancelled || myRun !== runId) return;
              setProviderError((c) => c ?? DEFAULT_KICKOFF_FAILED_ERROR);
            };
            void gw
              .request("chat.history", { sessionKey: ONBOARDING_SESSION_KEY, limit: 20 })
              .then((res) => {
                const msgs = res.ok ? (res.payload as { messages?: unknown[] })?.messages : null;
                const rows = Array.isArray(msgs) ? (msgs as Record<string, unknown>[]) : null;
                if (!rows || !latestKickoffIsCalmTrial(mapRawChatMessages(rows))) fail();
              }, fail);
          }
        })
        .catch(() => {
          if (cancelled || myRun !== runId) return;
          inFlight = false;
          if (settled) return;
          if (activeRetry && trigger === "initial") {
            settled = true;
            stopWaiting();
            setWaitingForRoute(false);
            setWaitingExhausted(false);
            setProviderError(DEFAULT_KICKOFF_FAILED_ERROR);
            return;
          }
          rpcRetryCount += 1;
          retryTimer = setTimeout(() => {
            retryTimer = undefined;
            ensureKickoff("poll");
          }, Math.min(500 * (2 ** rpcRetryCount), 5000));
        });
    };

    const startKickoff = (retry = false) => {
      if (cancelled) return;
      runId += 1;
      clearTimers();
      stopWaiting();
      settled = false;
      inFlight = false;
      pendingEventTrigger = false;
      activeRetry = retry;
      rpcRetryCount = 0;
      routeWaitAttempts = 0;
      setProviderError(null);
      setWaitingExhausted(false);
      ensureKickoff("initial");
    };

    startKickoffRef.current = startKickoff;
    startKickoff(false);
    return () => {
      startKickoffRef.current = null;
      cancelled = true;
      clearTimers();
      stopWaiting();
    };
  }, [gw]);

  const handleRetryKickoff = useCallback(() => {
    startKickoffRef.current?.(true);
  }, []);

  const handleAccountsLinkClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (showModal || event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target =
        event.target instanceof Element ? event.target : ((event.target as Node | null)?.parentElement ?? null);
      const link = target?.closest("a[href]") as HTMLAnchorElement | null;
      if (!link || (link.target && link.target !== "_self")) return;
      const path = safeAppPath(link.getAttribute("href"))?.split(/[?#]/, 1)[0]?.replace(/\/+$/, "");
      if (path !== "/admin/accounts") return;
      event.preventDefault();
      setShowModal(true);
    },
    [showModal],
  );

  // Hand off into the full app exactly once, on the onboarding session's own
  // (fixed, known) URL. No reload: the providers + live connection above the
  // gate are reused; handleOnboarded sets the URL and flips the gate so the app
  // remounts straight onto this same conversation.
  const finish = useCallback(() => {
    if (transitioned.current) return;
    transitioned.current = true;
    onOnboarded(ONBOARDING_SESSION_PATH);
  }, [onOnboarded]);

  // Drop the overlay once setup is recorded. onboarding_complete sets the
  // completion marker on the agent's final turn; the next run-complete sees it
  // (status onboarded) and, after a beat for the opener to read, transitions.
  // This does NOT depend on the agent's page.navigate firing -- the session path
  // is fixed and known, so the UI can always land it.
  const handleRunComplete = useCallback((info: RunCompleteInfo) => {
    if (!info.success) {
      const calm =
        info.modelFailure !== undefined
          ? isCalmFreeTrialFailure(parseTerminalModelFailure(info.modelFailure))
          : latestKickoffIsCalmTrial(info.messages, info.runId);
      if (calm) setProviderError(null);
      else if (info.error) setProviderError(info.error);
      return;
    }
    setWaitingForRoute(false);
    setWaitingExhausted(false);
    setProviderError(null);
    gw.request("onboarding.status", {})
      .then((res) => {
        const payload = res.payload as OnboardingStatusPayload | undefined;
        if (res.ok && payload?.onboarded) setTimeout(finish, 1500);
      })
      .catch(() => { /* stay on the chat; a manual refresh recovers */ });
  }, [gw, finish]);

  // Fallback: if the socket drops and reconnects (e.g. the runtime was
  // restarted for an unrelated reason) once setup is already saved, transition
  // softly -- still no full reload.
  useEffect(() => {
    if (status === "disconnected" || status === "connecting") {
      sawDisconnect.current = true;
    }
    if (sawDisconnect.current && status === "connected") {
      gw.request("onboarding.status", {})
        .then((res) => {
          const payload = res.payload as OnboardingStatusPayload | undefined;
          if (res.ok && payload?.onboarded) finish();
        })
        .catch(() => { /* stay on the chat; a manual refresh recovers */ });
    }
  }, [status, gw, finish]);

  return (
    // No router here. `ChatArtifactWorkspace` below calls `useNavigate`, so this
    // tree does need router context -- 42feaffd4 added a `BrowserRouter` for
    // exactly that -- but the app's router now opens ABOVE this gate
    // (App.tsx:119, thirteen lines before `<BootstrapGate>`), so mounting a
    // second one nested React Router inside itself, tripped its invariant, and
    // took the whole tree down: a blank screen after login for anyone not yet
    // onboarded (#616). The outer router supplies the context this needs, so
    // the fix is to use it rather than to add one.
    //
    // If the app's router ever moves below this gate again, 42feaffd4's
    // original crash returns instead -- that is the pairing the tests hold.
    <div className="fixed inset-0 bg-background z-50 flex flex-col" onClickCapture={handleAccountsLinkClick}>
      {providerError && (
        <BootstrapErrorBanner
          error={providerError}
          onRetry={handleRetryKickoff}
          onManageProviders={() => setShowModal(true)}
        />
      )}
      <Suspense fallback={null}>
        <ChatArtifactWorkspace
          agentName="main"
          sessionKey={ONBOARDING_SESSION_KEY}
          placeholder="Type a message..."
          centerOnEmpty
          hideAttachments
          hideChatHeaderControls
          hideRightPanel
          hideTranscriptScrollbar
          hideSpeakBack
          hideVoiceCall
          topRight={<AddAiAccountButton />}
          onRunComplete={handleRunComplete}
          welcomeMessage={
            <div className="w-full max-w-[795px] mx-auto px-3 pb-4 text-center">
              <h2 className="text-lg font-semibold text-foreground">
                Welcome to Arc
              </h2>
              <p className="text-sm text-muted-foreground mt-1">
                Let's get you set up.
              </p>
              {waitingForRoute && !providerError && (
                <div className="mt-2 flex flex-col items-center gap-2">
                  <p
                    role="status"
                    className="inline-flex items-center justify-center gap-1.5 text-xs text-muted-foreground"
                  >
                    {!waitingExhausted && (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    )}
                    <span>{KICKOFF_WAITING_MESSAGE}</span>
                  </p>
                  {waitingExhausted && (
                    <div className="flex items-center justify-center gap-2">
                      <button
                        type="button"
                        onClick={handleRetryKickoff}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-lg border border-border bg-background hover:bg-accent transition-colors"
                      >
                        <RefreshCw className="w-3 h-3" aria-hidden="true" />
                        Try again
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowModal(true)}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-lg border border-border bg-background hover:bg-accent transition-colors"
                      >
                        Manage providers
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          }
        />
      </Suspense>
      <ProviderFixModal
        open={showModal}
        recoveryMode={Boolean(providerError)}
        onOpenChange={setShowModal}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Error banner -- persistent strip at the top of the bootstrap screen.
// ---------------------------------------------------------------------------

function BootstrapErrorBanner({
  error,
  onRetry,
  onManageProviders,
}: {
  error: string;
  onRetry: () => void;
  onManageProviders: () => void;
}) {
  let displayError = error;
  const jsonStart = error.indexOf("{");
  if (jsonStart > 0) {
    try {
      const parsed = JSON.parse(error.slice(jsonStart));
      const inner = parsed?.error?.message ?? parsed?.message;
      if (typeof inner === "string") displayError = inner;
    } catch { /* use raw */ }
  }

  return (
    <div className="px-4 pt-3 shrink-0">
      <Notice tone="danger" accent className="max-w-2xl mx-auto">
        <AlertTriangle aria-hidden="true" />
        <NoticeTitle>
          Your AI provider returned an error
        </NoticeTitle>
        <NoticeText>
          {displayError}
        </NoticeText>
        <div className="flex items-center gap-2 mt-3">
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-xl border border-border bg-background hover:bg-accent transition-colors"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Try again
          </button>
          <button
            type="button"
            onClick={onManageProviders}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-full bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
          >
            Manage providers
          </button>
        </div>
      </Notice>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Provider fix modal -- instructions + ProvidersSection in a centred dialog.
// ---------------------------------------------------------------------------

function ProviderFixModal({
  open,
  onOpenChange,
  recoveryMode = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  recoveryMode?: boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[calc(100vh-4rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl"
      >
        <DialogHeader className="shrink-0 border-b border-border px-6 pb-4 pt-5 pr-12">
          <DialogTitle className="text-base">
            {recoveryMode ? "Fix your provider connection" : "Manage providers"}
          </DialogTitle>
          <DialogDescription className="sr-only">
            Manage the AI providers available during onboarding.
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 overflow-y-auto">
          <div className="px-6 pt-4 pb-2">
            {recoveryMode ? (
              <>
                <p className="text-sm text-muted-foreground leading-relaxed">
                  Your AI provider credentials may have expired or been revoked.
                  Use the controls below to <strong className="text-foreground">test</strong> your
                  connection, <strong className="text-foreground">refresh</strong> an expired
                  token, or <strong className="text-foreground">remove</strong> a broken provider
                  and add a new one.
                </p>
                <p className="text-sm text-muted-foreground leading-relaxed mt-2">
                  Once fixed, close this dialog and press <strong className="text-foreground">Try again</strong>.
                </p>
              </>
            ) : (
              <p className="text-sm text-muted-foreground leading-relaxed">
                Test, refresh, remove or add an AI provider here. Close this dialog to return to onboarding.
              </p>
            )}
          </div>

          <div className="px-4 pb-5 pt-2">
            <Suspense fallback={null}>
              <ProvidersSection embedded />
            </Suspense>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
