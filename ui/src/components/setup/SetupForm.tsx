import { useState, useEffect } from "react";
import { Loader2, Eye, EyeOff, ChevronDown, ChevronUp, AlertTriangle } from "lucide-react";
import { PLAYER_ONE_SURFACE } from "@/components/PlayerOneLogo";
import { PlayerOneLoginMark, LoginLogo, useTenantLogo } from "./LoginLogo";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { saveConfig, defaultConfig, normaliseUrl, resolveGatewayUrl, loadConfig, getPlayerOneAuthUrl, isDirectMode, sessionFrom } from "@/gateway/settings";
import { createPlayerOneAuthApi } from "@/gateway/playerOneAuthApi";
import { loadOrCreateDeviceIdentity } from "@/gateway/device-identity";
import type { GatewayConfig } from "@/gateway/types";
import { ConnectionStatus } from "./ConnectionStatus";
import {
  ErrorDetail,
  ErrorInfoBox,
  getErrorInfo,
  INSTANCE_RECONNECTING,
  INSTANCE_UNAVAILABLE,
} from "./setupErrors";
import { Notice, NoticeText } from "@/components/ui/notice";

interface SetupFormProps {
  initialError?: string | null;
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
  const [showPassword, setShowPassword] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [loginError, setLoginError] = useState<unknown>(null);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  // Player One auth now runs in the runtime process. Keep the reachability probe for
  // status messaging, but default to true and never block the login form.
  const [gatewayReachable, setGatewayReachable] = useState(() => lastGatewayReachable);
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

  const displayError: unknown = loginError ?? error ?? initialError ?? null;
  const hasError = displayError != null && displayError !== "";
  // "Temporarily unavailable" is the one failure worth sitting through: the
  // instance is restarting or updating and will answer on its own. Everything
  // else (bad password, wrong address) needs a person, so it still stops and
  // says so rather than hammering an answer that will not change.
  const errorInfo = hasError ? getErrorInfo(displayError) : null;
  const retryingConnection = !direct && errorInfo === INSTANCE_UNAVAILABLE;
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
        // Reachable is the end state for a login page: stop asking.
        if (!s.gatewayReachable) timer = setTimeout(() => void probe(), GATEWAY_PROBE_INTERVAL_MS);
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

  return (
    <div className="auth-mobile-dark min-h-screen flex bg-background">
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
                  id="gateway-token"
                  name="gateway-token"
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  className={inputCls + " pr-11 font-mono"}
                  placeholder="Runtime auth token"
                  type={showPassword ? "text" : "password"}
                  value={form.token}
                  onChange={(e) => set("token", e.target.value)}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  aria-label={showPassword ? "Hide token" : "Show token"}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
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
                  onClick={() => setShowPassword(!showPassword)}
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
                  <ErrorInfoBox info={INSTANCE_RECONNECTING} tone="info" />
                </div>
              )
            ) : hasError ? (
              <ErrorDetail error={displayError} />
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
