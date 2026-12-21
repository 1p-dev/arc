import { useState, useEffect, useMemo, useReducer } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Loader2, Eye, EyeOff, ChevronDown, ChevronUp, AlertTriangle } from "lucide-react";
import { PLAYER_ONE_SURFACE, PlayerOneLoginMark, LoginLogo, useTenantLogo } from "./LoginLogo";
import { PlayerOneLoader } from "@/components/PlayerOneLoader";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { saveConfig, defaultConfig, normaliseUrl, resolveGatewayUrl, loadConfig, getPlayerOneAuthUrl, isDirectMode, sessionFrom } from "@/gateway/settings";
import { createPlayerOneAuthApi } from "@/gateway/playerOneAuthApi";
import { loadOrCreateDeviceIdentity } from "@/gateway/device-identity";
import type { GatewayConfig, PlayerOneAuthLoginResponse, SignInStatus } from "@/gateway/types";
import { usePresentation } from "@/contexts/PresentationContext";
import { isFramedSidekickPanel } from "@/lib/sidekick-frame";
import {
  PLATFORM_SIGN_IN_ROUTE,
  clearFlow,
  currentReturnTo,
  forgetEndSessionLeave,
  isLeavingForEndSession,
  navigateTopLevel,
  parsePlatformSignInCallback,
  preparePlatformSignIn,
  readFlow,
  usesPlatformSignIn,
  type PlatformSignInErrorCode,
} from "@/lib/platform-sign-in";
import { isSelfHostedInstall, recordSelfHosted } from "@/lib/self-hosted";
import { ConnectionStatus } from "./ConnectionStatus";
import {
  ErrorDetail,
  ErrorInfoBox,
  getErrorInfo,
  getPlatformSignInErrorInfo,
  INSTANCE_UNAVAILABLE,
  PLATFORM_SIGN_IN_ANOTHER_ACCOUNT,
  PLATFORM_SIGN_IN_BUTTON,
  PLATFORM_SIGN_IN_COMPLETING,
  PLATFORM_SIGN_IN_FROM_PANEL,
  PLATFORM_SIGN_IN_UNAVAILABLE,
  resolveInstanceReconnecting,
} from "./setupErrors";
import { Notice, NoticeText } from "@/components/ui/notice";
import { Button } from "@/components/ui/button";

interface SetupFormProps {
  initialError?: string | null;
}

/** What a runtime that could not be asked is taken to offer: its own password form. */
const PASSWORD_SIGN_IN: SignInStatus = { methods: ["password"] };

/**
 * How long the form slot stays empty waiting for the probe's first answer
 * before the password form is drawn anyway. The answer is one same-origin
 * request and arrives in milliseconds; this only bounds a request that hangs.
 */
const SIGN_IN_PROBE_HOLD_MS = 4_000;

/**
 * The last sign-in status the probe answered, at module scope for the same
 * reason as `lastGatewayReachable` below: the form is remounted around a
 * submit, and a mount that forgot the method would draw the wrong form. Null
 * until the first answer of this page load: the slot is held empty rather
 * than drawn as a password form that a platform-backed installation then
 * replaces a paint later.
 */
let lastSignIn: SignInStatus | null = null;

/**
 * Whether this document has already left for the auth server on its own. A
 * platform-backed installation has no login page to stop at, so an
 * unauthenticated visit leaves at once; once per document, because the gate
 * remounts this form on status flips and a Back from the auth server restores
 * the page from the cache, and neither may bounce the person again.
 */
let autoStarted = false;

/** Forgets the probe's last answer and the automatic start, so a test starts from a fresh page load. */
export function resetSignInMemoryForTests(): void {
  lastSignIn = null;
  autoStarted = false;
}

/**
 * What finishing a platform sign-in came to. A failure still carries where
 * the person was going when this tab kept a flow, so the retry lands there.
 */
type CompletionOutcome =
  | { kind: "ok"; response: PlayerOneAuthLoginResponse; returnTo: string }
  | { kind: "error"; code: PlatformSignInErrorCode; returnTo?: string };

/**
 * The one exchange of a `/login?code=` for a session, at module scope. The
 * code is single use on the gateway, and the gate remounts this form on
 * status flips, so a mount that merely asked "have I exchanged this?" of its
 * own state could spend the code twice and fail the second time. A remount
 * finds the exchange here and awaits the same answer.
 */
let completion: { code: string; promise: Promise<CompletionOutcome>; applied: boolean } | null = null;

async function completePlatformSignIn(code: string, apiUrl: string): Promise<CompletionOutcome> {
  // The verifier is spent by the attempt, whichever way it goes: a second
  // completion with it would be refused anyway, and a stale one must not sit
  // in storage for a later, unrelated code to be posted with.
  const flow = readFlow();
  clearFlow();
  if (!flow) return { kind: "error", code: "state_invalid" };
  try {
    const { deviceId } = await loadOrCreateDeviceIdentity();
    const response = await createPlayerOneAuthApi(apiUrl, () => "").oidcComplete({
      code,
      codeVerifier: flow.verifier,
      deviceId,
    });
    return { kind: "ok", response, returnTo: flow.returnTo };
  } catch {
    // Whatever the reason (the code expired, was already spent, or the
    // instance did not answer), the only thing to do is start again, from
    // where the person was going.
    return { kind: "error", code: "exchange_failed", returnTo: flow.returnTo };
  }
}

/** How often to re-probe while the instance is still waking. */
const GATEWAY_PROBE_INTERVAL_MS = 10_000;

/** How long to wait before trying a failed sign-in again. */
const LOGIN_RETRY_INTERVAL_MS = 10_000;

/** How long a retry can run before we explain what is probably going on. */
const SLOW_CONNECT_NOTICE_MS = 5_000;

/**
 * When the current retry run started, at module scope alongside
 * `lastGatewayReachable`. The delayed notice measures from here so each
 * attempt cycling does not restart its clock and keep taking the explanation
 * away just as it was earned.
 */
let retryingSince: number | null = null;

/**
 * The last answer the reachability probe gave, at module scope.
 *
 * Submitting the form remounts this component, and mount state starting at the
 * optimistic `true` meant the "still waking up" note vanished and then came
 * back a moment later when the fresh probe answered -- a flash that shoved
 * everything under it down the page. Starting from what we already learned
 * keeps the note still across a remount; the probe below still corrects it.
 */
let lastGatewayReachable = true;

export function SetupForm({ initialError }: SetupFormProps) {
  const gateway = useGateway();
  const { status, error } = useGatewayStatus();
  const location = useLocation();
  const navigate = useNavigate();
  const framed = isFramedSidekickPanel(usePresentation());
  // How this installation signs people in. Starts from what the last probe
  // said, null when nothing has answered yet this page load, and the probe
  // below settles it.
  const [signIn, setSignIn] = useState<SignInStatus | null>(() => lastSignIn);
  // The platform's answer, when this is `/login` coming back from the auth
  // server. `/connect-device` has its own `?code=` (a companion's), so the
  // path is checked, not only the query.
  const callback = useMemo(
    () => (location.pathname === PLATFORM_SIGN_IN_ROUTE ? parsePlatformSignInCallback(location.search) : null),
    [location.pathname, location.search],
  );
  // The code exchange under way (initially: a code arrived), its failure, and
  // where a retry should land. All form-local: a gateway error status would
  // put the ConnectionManager's overlay over this form.
  const [completing, setCompleting] = useState(() => callback?.kind === "code");
  const [flowError, setFlowError] = useState<PlatformSignInErrorCode | null>(() =>
    callback?.kind === "error" ? callback.code : null,
  );
  const [flowReturnTo, setFlowReturnTo] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  // Draws the page again when a back/forward cache restore lets go of a
  // logout's leave, which lives at module scope with the leave itself.
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const [form, setForm] = useState<GatewayConfig>(() => {
    // loadConfig() auto-derives the URL from window.location.hostname when
    // no saved config exists, so a LAN device hitting :3248 gets
    // ws://<lan-ip>:19001 prefilled. Token still has to be entered.
    const saved = loadConfig();
    return { ...defaultConfig, ...saved, sidecarUrl: getPlayerOneAuthUrl() };
  });
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const apiUrl = getPlayerOneAuthUrl();
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [loginError, setLoginError] = useState<unknown>(null);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  // Player One auth now runs in the runtime process. Keep the reachability probe for
  // status messaging, but default to true and never block the login form.
  const [gatewayReachable, setGatewayReachable] = useState(() => lastGatewayReachable);
  const [selfHosted, setSelfHosted] = useState(() => isSelfHostedInstall());
  const [showSlowNotice, setShowSlowNotice] = useState(false);
  // Bumped after every finished attempt, so the retry effect below re-arms
  // even when the new error is equivalent to the last one.
  const [attempt, setAttempt] = useState(0);

  const isConnecting =
    status === "connecting" || status === "challenge" || status === "authenticating";

  function set(field: keyof GatewayConfig, value: string) {
    setForm((f) => ({ ...f, [field]: value }));
  }

  const direct = isDirectMode();
  // Nothing is drawn in the form slot until this is true: a platform-backed
  // installation must never show password fields, not even for one paint.
  // Coming back from the auth server (`/login?code=` or `?error=`) is itself
  // the answer, so the exchange starts without waiting for the probe.
  const presumedPlatform = signIn === null && callback !== null;
  const signInKnown = direct || signIn !== null || presumedPlatform;
  const platformSignIn = !direct && (signIn !== null ? usesPlatformSignIn(signIn) : presumedPlatform);
  const platformReady = signIn?.platform?.ready !== false;

  const displayError: unknown = loginError ?? error ?? initialError ?? null;
  const hasError = displayError != null && displayError !== "";
  // "Temporarily unavailable" is the one failure worth sitting through: the
  // instance is restarting or updating and will answer on its own. Everything
  // else (bad password, wrong address) needs a person, so it still stops and
  // says so rather than hammering an answer that will not change. A platform
  // sign-in has no credentials here to retry with, so it never retries.
  const errorInfo = hasError ? getErrorInfo(displayError) : null;
  const retryingConnection = !direct && !platformSignIn && errorInfo === INSTANCE_UNAVAILABLE;
  // Spinning covers the whole wait: the request itself, the runtime handshake,
  // and the pauses between retries.
  const busy = isLoggingIn || isConnecting || retryingConnection;

  // Probe runtime reachability on mount, then keep probing while it is still
  // waking. The note promises we will keep trying; before this it was a single
  // mount-time check, so the note sat there unchanged however long the
  // instance took, and never cleared itself once the instance came up.
  useEffect(() => {
    if (direct) return; // direct mode connects with a runtime token; no Player One auth probe
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const probe = async () => {
      try {
        const s = await createPlayerOneAuthApi(apiUrl, () => "").gatewayStatus();
        if (cancelled) return;
        lastGatewayReachable = s.gatewayReachable;
        setGatewayReachable(s.gatewayReachable);
        if (s.selfHosted === true) {
          recordSelfHosted(true);
          setSelfHosted(true);
        } else if (s.signIn) {
          recordSelfHosted(false);
          setSelfHosted(isSelfHostedInstall());
        }
        // A runtime that says how it signs people in is believed. The probe's
        // own fail-open answer (the runtime could not be reached) says
        // nothing: the last answer stands, or the password form is drawn when
        // there is none yet, and the probe keeps asking so a platform-backed
        // installation that was away is drawn right once it answers.
        if (s.signIn) {
          lastSignIn = s.signIn;
          setSignIn(s.signIn);
        } else if (lastSignIn === null) {
          lastSignIn = PASSWORD_SIGN_IN;
          setSignIn(PASSWORD_SIGN_IN);
        }
        // Reachable is the end state for a login page: stop asking. Unless
        // the platform sign-in is not ready yet, where the notice promises
        // to keep checking, and there is no password to fall back to.
        const platformWaiting = usesPlatformSignIn(s.signIn) && s.signIn?.platform?.ready === false;
        if (!s.gatewayReachable || !s.signIn || platformWaiting) {
          timer = setTimeout(() => void probe(), GATEWAY_PROBE_INTERVAL_MS);
        }
      } catch {
        if (cancelled) return;
        // A probe that did not come back says the platform did not answer, not
        // that the instance is down -- so hold the last answer rather than
        // inventing one, but keep checking so a blip does not end the polling.
        timer = setTimeout(() => void probe(), GATEWAY_PROBE_INTERVAL_MS);
      }
    };

    void probe();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [apiUrl, direct]);

  // The slot is held empty only for the probe's first answer. A request that
  // hangs would hold it for good, so past a few seconds the password form is
  // drawn anyway; the probe's answer, when it comes, still corrects it.
  useEffect(() => {
    if (signInKnown) return;
    const id = setTimeout(() => {
      if (lastSignIn === null) {
        lastSignIn = PASSWORD_SIGN_IN;
        setSignIn(PASSWORD_SIGN_IN);
      }
    }, SIGN_IN_PROBE_HOLD_MS);
    return () => clearTimeout(id);
  }, [signInKnown]);

  // A short wait is ordinary and needs no explanation -- the spinning button
  // is the whole story. Past a few seconds it stops being obvious that
  // anything is happening, so say what is probably going on. Measured from
  // when the retrying started, so a cycling attempt does not reset it.
  useEffect(() => {
    if (!retryingConnection) {
      retryingSince = null;
      setShowSlowNotice(false);
      return;
    }
    if (retryingSince === null) retryingSince = Date.now();
    const waited = Date.now() - retryingSince;
    if (waited >= SLOW_CONNECT_NOTICE_MS) {
      setShowSlowNotice(true);
      return;
    }
    const id = setTimeout(() => setShowSlowNotice(true), SLOW_CONNECT_NOTICE_MS - waited);
    return () => clearTimeout(id);
  }, [retryingConnection]);

  // "It should connect automatically" was a claim nothing kept: a failed
  // sign-in simply stopped, and the instance coming back a minute later did
  // nothing until the operator clicked again. Try it again on a timer for as
  // long as the failure is one that time can fix.
  useEffect(() => {
    if (!retryingConnection || isLoggingIn) return;
    const id = setTimeout(() => void runLogin(), LOGIN_RETRY_INTERVAL_MS);
    return () => clearTimeout(id);
    // runLogin reads current form state on each call; `attempt` is what makes
    // this fire again after an attempt that failed the same way as the last.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retryingConnection, isLoggingIn, attempt]);

  // Coming back from the auth server with an error: the flow this tab kept
  // still knows where the person was going, which is where a retry should
  // land. Read once and cleared; its verifier is of no further use.
  useEffect(() => {
    if (callback?.kind !== "error") return;
    const flow = readFlow();
    clearFlow();
    if (flow) setFlowReturnTo(flow.returnTo);
  }, [callback]);

  // Coming back with a code: exchange it once (the module-scope latch keeps
  // a remount from spending it twice), then do exactly what a password login
  // does with the answer, and put the URL back where the person was going.
  useEffect(() => {
    if (callback?.kind !== "code") return;
    const { code } = callback;
    if (!completion || completion.code !== code) {
      completion = { code, promise: completePlatformSignIn(code, apiUrl), applied: false };
    }
    const current = completion;
    let cancelled = false;
    void current.promise.then((outcome) => {
      if (cancelled) return;
      if (outcome.kind === "error") {
        setFlowError(outcome.code);
        if (outcome.returnTo) setFlowReturnTo(outcome.returnTo);
        setCompleting(false);
        return;
      }
      // A session is stored and connected once, however many times this
      // effect subscribes to the settled answer.
      if (current.applied) return;
      current.applied = true;
      const config: GatewayConfig = {
        ...form,
        url: resolveGatewayUrl(outcome.response.gatewayUrl),
        token: "",
        bootstrapToken: outcome.response.bootstrapToken ?? "", // secret-scan-ok: bootstrap token copied from the login answer, no literal
        ...sessionFrom(outcome.response),
      };
      setForm(config);
      saveConfig(config);
      gateway.connect(config);
      setLoginError(null);
      // Through the router, not `history.replaceState` on its own: the
      // routes read the router's location, and a bare replace would leave
      // them thinking the page is still `/login`.
      navigate(outcome.returnTo, { replace: true });
    });
    return () => {
      cancelled = true;
    };
    // `form` is the saved config the login overlays; the exchange runs once
    // per code, not once per keystroke in fields this branch does not show.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [callback, apiUrl, gateway, navigate]);

  // Pressing Back on the auth server can bring this page out of the
  // back/forward cache exactly as it was left: the button still spinning for
  // a departure that has since been undone. The restore announces itself as
  // a persisted `pageshow`, which is where the latch lets go; a fresh load
  // has nothing to let go of. A page that was leaving for the end-session
  // page after a logout is let go of the same way, and shows its button
  // rather than leaving for a sign-in at once: Back lands here, not forward.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      setStarting(false);
      if (forgetEndSessionLeave()) {
        autoStarted = true;
        rerender();
      }
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  // Straight to the auth server: a platform-backed installation shows no
  // login page of its own on a plain unauthenticated visit, and the page a
  // sign-out comes back to is one of those, so it leaves again (the auth
  // server's own session ended too, so it asks for the password). Not when
  // the auth server has just answered (`/login?code=` is being exchanged,
  // `?error=` must wait for a press, because the same request would get the
  // same refusal), not inside the Sidekick panel (the host signs the frame
  // in), and not while the platform is not ready. Nor while a logout in this
  // page is leaving for the end-session page: that leave must be the last
  // navigation, or the auth server's session survives it (#68).
  const leavingForEndSession = isLeavingForEndSession();
  const autoStartDue =
    !autoStarted &&
    !leavingForEndSession &&
    platformSignIn &&
    platformReady &&
    !framed &&
    callback === null &&
    !completing &&
    !starting;
  useEffect(() => {
    if (!autoStartDue) return;
    autoStarted = true;
    void startPlatformFlow();
    // startPlatformFlow reads the current location and flow state when it runs;
    // the latch above makes this a once-per-document decision.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStartDue]);
  // Known in the render itself, not only once the effect above has run: the
  // frame between the probe's answer and the leave would otherwise draw the
  // button for an instant.
  const aboutToLeave = autoStartDue && !flowError;

  // The button on a platform-backed installation. Where to come back to is
  // this tab's current place, unless this is `/login` after a refusal or a
  // failed exchange, where the flow that was spent still knows.
  async function startPlatformFlow(prompt?: "login") {
    setStarting(true);
    const startUrl = await preparePlatformSignIn({
      authBaseUrl: apiUrl,
      returnTo: flowReturnTo ?? currentReturnTo(window.location),
      ...(prompt ? { prompt } : {}),
    });
    if (!startUrl) {
      // The browser refused to keep the verifier (private mode with storage
      // off, say). Without it the code that comes back could not be used.
      setFlowError("sign_in_failed");
      setStarting(false);
      return;
    }
    navigateTopLevel(startUrl);
  }

  function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    void runLogin();
  }

  async function runLogin() {
    // The previous error stays on screen for the duration of the attempt.
    // Clearing it here made the box vanish the instant you pressed the button
    // and reappear a moment later when the attempt failed again -- a flash
    // that shoved everything under it down the page on every try.
    setIsLoggingIn(true);

    try {
      if (direct) {
        // Direct mode: connect straight to runtime with URL + token from form
        const config: GatewayConfig = {
          ...form,
          url: normaliseUrl(form.url),
        };
        setForm(config);
        saveConfig(config);
        gateway.connect(config);
        setLoginError(null);
      } else {
        const playerOneAuthApi = createPlayerOneAuthApi(apiUrl, () => "");
        // Send the device identity so Player One auth binds this session to the
        // device (enables server-side device-revoke).
        const { deviceId } = await loadOrCreateDeviceIdentity();
        const loginResponse = await playerOneAuthApi.login(username, password, deviceId);

        const config: GatewayConfig = {
          ...form,
          url: resolveGatewayUrl(loginResponse.gatewayUrl),
          // The shared master runtime token is no longer handed to the browser;
          // pairing happens via the bootstrap token -> per-device token.
          token: "",
          bootstrapToken: loginResponse.bootstrapToken ?? "",
          ...sessionFrom(loginResponse),
        };

        setForm(config);
        saveConfig(config);
        gateway.connect(config);
        // The attempt worked, so any error left on screen from an earlier one
        // is stale. This is the only place it clears.
        setLoginError(null);

        // Nudge the browser's password manager to offer to save these
        // credentials. An SPA login never navigates, so Chromium's heuristic
        // usually misses it -- store the credential explicitly. Other browsers
        // (Safari/Firefox) rely on the autocomplete="username"/"current-password"
        // hints on the inputs above. Best-effort: unsupported or declined is fine.
        try {
          const w = window as unknown as {
            PasswordCredential?: new (data: { id: string; password: string; name?: string }) => Credential;
          };
          if (w.PasswordCredential && navigator.credentials?.store) {
            await navigator.credentials.store(new w.PasswordCredential({ id: username, password, name: username }));
          }
        } catch {
          /* password manager unsupported or the save was declined */
        }
      }
    } catch (err) {
      setLoginError(err ?? new Error("Login failed"));
      // Re-arms the retry effect below: the error object can be equivalent to
      // the last one, so the attempt count is what tells it a try just ended.
      setAttempt((n) => n + 1);
    } finally {
      setIsLoggingIn(false);
    }
  }

  // Runtime reachability no longer blocks login. If Player One auth can mint a
  // session but the runtime is still waking, we let the user sign in and hand
  // off to the ConnectionManager, which sits on the connecting/retry card until
  // the runtime comes up -- same auto-retry as any other reconnect.
  const canSubmit = Boolean(
    direct ? form.url.trim() && form.token.trim() : username.trim() && password.trim(),
  );

  const [tenantLogo, dropTenantLogo] = useTenantLogo();

  // The platform button spins through the whole wait, as the password one
  // does: leaving for the auth server, the exchange, and the handshake.
  const platformBusy = starting || completing || isConnecting;
  const anotherAccount = flowError === "access_denied";

  // Nothing but the waiting icon while there is nothing for the person to
  // do: before the instance has said how it signs people in, while a platform
  // sign-in is leaving for the auth server, while a code that came back is
  // being exchanged, and while a logout is leaving for the end-session page.
  // The heading, the text and the button are a login page, and a
  // platform-backed installation shows one only when a press is needed: an
  // error came back, or a Back restored it.
  const waiting =
    leavingForEndSession ||
    !signInKnown ||
    (platformSignIn && !framed && (completing || (starting && !flowError) || aboutToLeave));
  // Scope secret reveal to the active form surface (direct token vs auth password)
  // so switching modes or leaving the form never mounts a secret input as type="text",
  // not even for one render frame.
  // Reset at render time rather than in a passive useEffect: an effect scheduled after a mode
  // or probe transition can flush after an immediate Show click and snap the input back to password.
  const revealScope = waiting
    ? "waiting"
    : platformSignIn
      ? "platform"
      : direct
        ? "direct"
        : "auth";
  const [prevRevealScope, setPrevRevealScope] = useState(revealScope);
  const [shownRevealScope, setShownRevealScope] = useState<string | null>(null);
  if (prevRevealScope !== revealScope) {
    setPrevRevealScope(revealScope);
    if (shownRevealScope !== null) setShownRevealScope(null);
  }
  const revealActive = shownRevealScope === revealScope;
  const showToken = direct && revealActive;
  const showPassword = !direct && revealActive;
  const waitingLabel = leavingForEndSession
    ? "Signing you out"
    : !signInKnown
      ? "Checking how this installation signs you in"
      : "Signing you in";

  if (waiting) {
    // The same picture as the boot splash in index.html: the logo's three
    // bars, big, centred on a plain page. No login layout, no branding panel,
    // nothing that the next moment might take away.
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <PlayerOneLoader size="clamp(3.5rem, 11vw, 6rem)" label={waitingLabel} />
      </div>
    );
  }

  if (platformSignIn) {
    // A platform-backed installation has no login page: when it is not
    // leaving for the auth server it has something to say (no access, a
    // failed exchange, the platform not ready, a Back restored this) and one
    // button, on a plain page. The split layout with
    // the heading and the intro belongs to the password form alone.
    return (
      <div className="min-h-screen flex items-center justify-center bg-background px-6" data-sign-in="required">
        <div className="w-full max-w-sm space-y-6">
          <div className="flex justify-center">
            <LoginLogo className="h-12" tenantLogo={tenantLogo} onTenantLogoError={dropTenantLogo} onPage />
          </div>
          {/* No credentials are typed here; the auth server takes them, and
              the gateway exchanges what comes back for the same session a
              password login mints. */}
          <div className="space-y-5" data-platform-sign-in>
            {framed ? (
              // Inside the Sidekick panel the host seeds the sign-in; a
              // top-level redirect from inside a frame is never attempted.
              <p className="text-sm text-muted-foreground">{PLATFORM_SIGN_IN_FROM_PANEL}</p>
            ) : (<>
              {!platformReady && !completing && (
                <div className="space-y-2">
                  <ErrorInfoBox info={PLATFORM_SIGN_IN_UNAVAILABLE} tone="info" />
                  {signIn.platform?.error && (
                    <p className="break-words text-xs text-muted-foreground">{signIn.platform.error}</p>
                  )}
                </div>
              )}

              {flowError && !completing ? (
                <ErrorInfoBox
                  info={getPlatformSignInErrorInfo(flowError)}
                  tone={flowError === "login_required" ? "info" : "error"}
                />
              ) : !completing && hasError ? (
                <ErrorDetail error={displayError} />
              ) : null}

              <Button
                type="button"
                size="lg"
                className="w-full"
                disabled={platformBusy || !platformReady}
                onClick={() => void startPlatformFlow(anotherAccount ? "login" : undefined)}
              >
                {platformBusy && <Loader2 className="animate-spin" aria-hidden="true" />}
                {completing
                  ? PLATFORM_SIGN_IN_COMPLETING
                  : isConnecting
                    ? "Connecting…"
                    : anotherAccount
                      ? PLATFORM_SIGN_IN_ANOTHER_ACCOUNT
                      : PLATFORM_SIGN_IN_BUTTON}
              </Button>

              {!hasError && status !== "disconnected" && (
                <ConnectionStatus status={status} error={null} />
              )}
            </>)}
          </div>
        </div>
      </div>
    );
  }

  return (
    // `data-sign-in="required"` marks the document as needing a sign-in, for
    // the Sidekick shells to probe instead of looking for password inputs
    // that a platform-backed installation does not have.
    <div className="auth-mobile-dark min-h-screen flex bg-background" data-sign-in="required">
      {/* Left decorative panel — sits on the dark slate brand surface */}
      <div className="hidden lg:flex lg:w-[45%] relative overflow-hidden text-white" style={{ backgroundColor: PLAYER_ONE_SURFACE }}>
        <div className="dot-grid-drift absolute opacity-[0.07]" style={{
          // Oversized so the breathing zoom's scale-down never exposes an edge
          // inside the overflow-hidden panel.
          inset: '-15%',
          backgroundImage: `radial-gradient(circle at 1px 1px, #ffffff 1px, transparent 0)`,
          backgroundSize: '32px 32px',
        }} />
        <div className="relative z-10 flex flex-col justify-between p-12 w-full">
          <LoginLogo className="h-[35px] mt-3" tenantLogo={tenantLogo} onTenantLogoError={dropTenantLogo} />

          <div className="space-y-6 max-w-sm">
            <h2 className="text-3xl font-bold leading-tight tracking-tight">
              Your AI operations,<br />one dashboard.
            </h2>
            <p className="text-base opacity-60 leading-relaxed">
              Sign in to your installation to deploy agent teams, coordinate jobs, and keep every run on track, all from one place.
            </p>
            {/* A tenant logo takes the top slot; Player One steps down to here. */}
            {tenantLogo && <PlayerOneLoginMark className="h-4" />}
          </div>

          <p className="text-xs opacity-30">
            Secured with end-to-end encryption
          </p>
        </div>
      </div>

      {/* Right form panel — light split-panel on lg+, full dark slate on mobile */}
      <div className="flex-1 flex flex-col">
        {/* Mobile logo — the same marks on the same slate surface. There is no
            panel description here, so Player One steps down to sit under the tenant
            logo instead. */}
        <div className="lg:hidden flex flex-col items-center gap-3 pt-12 pb-2">
          {/* Row wrappers: the marks self-start, which a column would left-align. */}
          <div className="flex">
            <LoginLogo className="h-7" tenantLogo={tenantLogo} onTenantLogoError={dropTenantLogo} />
          </div>
          {tenantLogo && (
            <div className="flex">
              <PlayerOneLoginMark className="h-4" />
            </div>
          )}
        </div>

        <div className="flex-1 flex items-center justify-center px-6 pb-10 sm:px-12 lg:p-12">
        <div className="w-full max-w-sm">
          <div className="space-y-2 mb-8">
            <h1 className="text-2xl font-bold text-foreground tracking-tight">
              {direct ? "Connect to runtime" : "Sign in"}
            </h1>
            <p className="text-sm text-muted-foreground">
              {direct
                ? "Enter your runtime URL and token."
                : "Enter your installation URL and credentials to get started."}
            </p>
          </div>

                    <form onSubmit={handleLogin} className="space-y-5">
            {direct ? (<>
            {/* Direct mode: Runtime URL + Token */}
            <div className="space-y-2">
              <label htmlFor="gateway-url" className="text-sm font-medium text-foreground">Runtime URL</label>
              <input
                id="gateway-url"
                name="gateway-url"
                type="url"
                inputMode="url"
                autoComplete="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className={inputCls}
                placeholder="wss://gateway.example.com"
                value={form.url}
                onChange={(e) => set("url", e.target.value)}
                autoFocus
              />
            </div>

            <div className="space-y-2">
              <label htmlFor="gateway-token" className="text-sm font-medium text-foreground">Token</label>
              <div className="relative">
                {/* autoComplete="off": this is a machine credential for one
                    gateway, not an account password. Left unmarked, it is the
                    only password-typed field on the form, so a manager offers
                    to save it as the Player One account's password and then fills it
                    back into the real password box next visit. */}
                <input
                  key="gateway-token"
                  id="gateway-token"
                  name="gateway-token"
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  className={inputCls + " pr-11 font-mono"}
                  placeholder="Runtime auth token"
                  type={showToken ? "text" : "password"}
                  value={form.token}
                  onChange={(e) => set("token", e.target.value)}
                />
                <button
                  type="button"
                  onClick={() =>
                    setShownRevealScope((prev) => (prev === revealScope ? null : revealScope))
                  }
                  aria-label={showToken ? "Hide token" : "Show token"}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                >
                  {showToken ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>
            </>) : (<>
            {/* Player One auth mode: username and password */}
            <div className="space-y-2">
              <label htmlFor="login-username" className="text-sm font-medium text-foreground">Username</label>
              {/* A username is a literal string, so the phone's helpful
                  capital and its autocorrect are both wrong here -- and a
                  silently altered username misses the saved credential as well
                  as the login. */}
              <input
                id="login-username"
                name="username"
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="next"
                className={inputCls}
                placeholder="Enter your username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoFocus
              />
            </div>

            <div className="space-y-2">
              <label htmlFor="login-password" className="text-sm font-medium text-foreground">Password</label>
              <div className="relative">
                <input
                  key="login-password"
                  id="login-password"
                  name="password"
                  autoComplete="current-password"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  enterKeyHint="go"
                  className={inputCls + " pr-11"}
                  placeholder="Enter your password"
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
                <button
                  type="button"
                  onClick={() =>
                    setShownRevealScope((prev) => (prev === revealScope ? null : revealScope))
                  }
                  aria-label={showPassword ? "Hide password" : "Show password"}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>
            </>)}

            {/* Advanced toggle (direct mode only) */}
            {direct && (<>
            <button
              type="button"
              onClick={() => setShowAdvanced(!showAdvanced)}
              className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors"
            >
              {showAdvanced ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
              Advanced options
            </button>

            {showAdvanced && (
              <div className="space-y-4 pt-1 border-t border-border">
                {/* autoComplete="off" on both: neither is a personal detail,
                    and an unmarked text box on a login form is exactly what a
                    manager fills with a stored name or email. */}
                <div className="space-y-2 pt-4">
                  <label htmlFor="gateway-session-key" className="text-sm font-medium text-foreground">Session Key</label>
                  <input
                    id="gateway-session-key"
                    name="gateway-session-key"
                    autoComplete="off"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    className="w-full h-11 rounded-lg border border-border bg-background px-3.5 text-sm text-foreground placeholder:text-muted-foreground outline-none transition-colors focus:border-primary focus:ring-2 focus:ring-primary/20"
                    placeholder="team-agent-main"
                    value={form.sessionKey}
                    onChange={(e) => set("sessionKey", e.target.value)}
                  />
                </div>
                <div className="space-y-2">
                  <label htmlFor="gateway-language" className="text-sm font-medium text-foreground">Language</label>
                  <input
                    id="gateway-language"
                    name="gateway-language"
                    autoComplete="off"
                    className="w-full h-11 rounded-lg border border-border bg-background px-3.5 text-sm text-foreground placeholder:text-muted-foreground outline-none transition-colors focus:border-primary focus:ring-2 focus:ring-primary/20"
                    placeholder="English"
                    value={form.language}
                    onChange={(e) => set("language", e.target.value)}
                  />
                </div>
              </div>
            )}
            </>)}

            {/* Pre-sign-in heads-up only. Once an attempt is under way the
                button and the box below carry the state, and two things
                saying "still connecting" is one too many. */}
            {!direct && !gatewayReachable && !retryingConnection && (
              <Notice tone="warning" accent>
                <AlertTriangle aria-hidden="true" />
                <NoticeText>Your installation is still waking up. You can sign in now and we&rsquo;ll keep trying to connect, it can take up to 10 minutes.</NoticeText>
              </Notice>
            )}

            {/* Sign in button. It keeps spinning through the gaps between
                retries, not just while a request is in flight: the wait is one
                continuous act of connecting from where the operator sits, and
                a button that fell idle every ten seconds would read as having
                given up. */}
            <button
              type="submit"
              disabled={busy || !canSubmit}
              className="w-full h-11 rounded-lg bg-foreground text-background text-sm font-semibold hover:opacity-90 transition-opacity disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-2"
            >
              {busy && <Loader2 className="w-4 h-4 animate-spin" />}
              {retryingConnection
                ? "Connecting…"
                : isLoggingIn
                  ? "Signing in…"
                  : isConnecting
                    ? "Connecting…"
                    : direct ? "Connect" : "Sign in"}
            </button>

            {/* While retrying, the spinning button is the status for the first
                few seconds. Only once the wait is long enough to look stuck
                does the calm box fade in to explain it -- and it explains
                rather than alarms: nothing is broken, the instance is just not
                back yet. Other failures need a person, so they show at once. */}
            {retryingConnection ? (
              showSlowNotice && (
                <div className="animate-in fade-in duration-700 motion-reduce:animate-none">
                  <ErrorInfoBox info={resolveInstanceReconnecting(selfHosted)} tone="info" />
                </div>
              )
            ) : hasError ? (
              <ErrorDetail error={displayError} selfHosted={selfHosted} />
            ) : null}

            {!hasError && status !== "disconnected" && (
              <ConnectionStatus status={status} error={null} />
            )}
          </form>
        </div>
        </div>
      </div>
    </div>
  );
}

const inputCls =
  "w-full h-11 rounded-lg border border-border bg-background px-3.5 text-sm text-foreground placeholder:text-muted-foreground outline-none transition-colors focus:border-primary focus:ring-2 focus:ring-primary/20";
