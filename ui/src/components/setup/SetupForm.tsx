import { useState, useEffect } from "react";
import { Loader2, Eye, EyeOff, ChevronDown, ChevronUp, AlertTriangle } from "lucide-react";
import { EASY_SURFACE } from "@/components/EasyLogo";
import { LoginLogo } from "./LoginLogo";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { saveConfig, defaultConfig, normaliseUrl, resolveGatewayUrl, loadConfig, getEasyAuthUrl, isDirectMode } from "@/gateway/settings";
import { createEasyAuthApi } from "@/gateway/easyAuthApi";
import { loadOrCreateDeviceIdentity } from "@/gateway/device-identity";
import type { GatewayConfig } from "@/gateway/types";
import { ConnectionStatus } from "./ConnectionStatus";
import { ErrorDetail } from "./setupErrors";

interface SetupFormProps {
  initialError?: string | null;
}

/** How often to re-probe while the instance is still waking. */
const GATEWAY_PROBE_INTERVAL_MS = 10_000;

/** How long an instance may stay unreachable before we say more about why. */
const SLOW_CONNECT_NOTICE_MS = 5_000;

/**
 * When we first saw the instance as unreachable, at module scope alongside
 * `lastGatewayReachable`. The delayed notice measures from here so a remount
 * does not restart its clock -- otherwise submitting after a minute of waiting
 * would take the explanation away and make you earn it again.
 */
let unreachableSince: number | null = null;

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
    return { ...defaultConfig, ...saved, sidecarUrl: getEasyAuthUrl() };
  });
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const apiUrl = getEasyAuthUrl();
  const [showPassword, setShowPassword] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [loginError, setLoginError] = useState<unknown>(null);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  // Easy auth now runs in the gateway process. Keep the reachability probe for
  // status messaging, but default to true and never block the login form.
  const [gatewayReachable, setGatewayReachable] = useState(() => lastGatewayReachable);
  const [showSlowNotice, setShowSlowNotice] = useState(false);

  const isConnecting =
    status === "connecting" || status === "challenge" || status === "authenticating";

  function set(field: keyof GatewayConfig, value: string) {
    setForm((f) => ({ ...f, [field]: value }));
  }

  const direct = isDirectMode();

  // Probe gateway reachability on mount, then keep probing while it is still
  // waking. The note promises we will keep trying; before this it was a single
  // mount-time check, so the note sat there unchanged however long the
  // instance took, and never cleared itself once the instance came up.
  useEffect(() => {
    if (direct) return; // direct mode connects with a gateway token; no Easy auth probe
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const probe = async () => {
      try {
        const s = await createEasyAuthApi(apiUrl, () => "").gatewayStatus();
        if (cancelled) return;
        lastGatewayReachable = s.gatewayReachable;
        unreachableSince = s.gatewayReachable ? null : (unreachableSince ?? Date.now());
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

  // A short wait is ordinary and needs no explanation. A long one does, so
  // after a few seconds say what is probably going on -- measured from when
  // the wait started, not from this mount, so it survives a submit.
  useEffect(() => {
    if (direct || gatewayReachable) {
      setShowSlowNotice(false);
      return;
    }
    if (unreachableSince === null) unreachableSince = Date.now();
    const waited = Date.now() - unreachableSince;
    if (waited >= SLOW_CONNECT_NOTICE_MS) {
      setShowSlowNotice(true);
      return;
    }
    const id = setTimeout(() => setShowSlowNotice(true), SLOW_CONNECT_NOTICE_MS - waited);
    return () => clearTimeout(id);
  }, [direct, gatewayReachable]);

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setLoginError(null);
    setIsLoggingIn(true);

    try {
      if (direct) {
        // Direct mode: connect straight to gateway with URL + token from form
        const config: GatewayConfig = {
          ...form,
          url: normaliseUrl(form.url),
        };
        setForm(config);
        saveConfig(config);
        gateway.connect(config);
      } else {
        const easyAuthApi = createEasyAuthApi(apiUrl, () => "");
        // Send the device identity so Easy auth binds this session to the
        // device (enables server-side device-revoke).
        const { deviceId } = await loadOrCreateDeviceIdentity();
        const loginResponse = await easyAuthApi.login(username, password, deviceId);

        const config: GatewayConfig = {
          ...form,
          url: resolveGatewayUrl(loginResponse.gatewayUrl),
          // The shared master gateway token is no longer handed to the browser;
          // pairing happens via the bootstrap token -> per-device token.
          token: "",
          bootstrapToken: loginResponse.bootstrapToken ?? "",
          sidecarToken: loginResponse.token,
        };

        setForm(config);
        saveConfig(config);
        gateway.connect(config);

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
    } finally {
      setIsLoggingIn(false);
    }
  }

  const displayError: unknown = loginError ?? error ?? initialError ?? null;
  const hasError = displayError != null && displayError !== "";
  // Gateway reachability no longer blocks login. If Easy auth can mint a
  // session but the gateway is still waking, we let the user sign in and hand
  // off to the ConnectionManager, which sits on the connecting/retry card until
  // the gateway comes up -- same auto-retry as any other reconnect.
  const canSubmit = Boolean(
    direct ? form.url.trim() && form.token.trim() : username.trim() && password.trim(),
  );

  return (
    <div className="auth-mobile-dark min-h-screen flex bg-background">
      {/* Left decorative panel — sits on the dark slate brand surface */}
      <div className="hidden lg:flex lg:w-[45%] relative overflow-hidden text-white" style={{ backgroundColor: EASY_SURFACE }}>
        <div className="dot-grid-drift absolute opacity-[0.07]" style={{
          // Oversized so the breathing zoom's scale-down never exposes an edge
          // inside the overflow-hidden panel.
          inset: '-15%',
          backgroundImage: `radial-gradient(circle at 1px 1px, #ffffff 1px, transparent 0)`,
          backgroundSize: '32px 32px',
        }} />
        <div className="relative z-10 flex flex-col justify-between p-12 w-full">
          <LoginLogo className="h-[35px] mt-3" />

          <div className="space-y-6 max-w-sm">
            <h2 className="text-3xl font-bold leading-tight tracking-tight">
              Your AI operations,<br />one dashboard.
            </h2>
            <p className="text-base opacity-60 leading-relaxed">
              Sign in to your instance to deploy agent teams, coordinate jobs, and keep every run on track, all from one place.
            </p>
          </div>

          <p className="text-xs opacity-30">
            Secured with end-to-end encryption
          </p>
        </div>
      </div>

      {/* Right form panel — light split-panel on lg+, full dark slate on mobile */}
      <div className="flex-1 flex flex-col">
        {/* Mobile logo — the same white mark on the same slate surface. */}
        <div className="lg:hidden flex justify-center pt-12 pb-2">
          <LoginLogo className="h-7" />
        </div>

        <div className="flex-1 flex items-center justify-center px-6 pb-10 sm:px-12 lg:p-12">
        <div className="w-full max-w-sm">
          <div className="space-y-2 mb-8">
            <h1 className="text-2xl font-bold text-foreground tracking-tight">
              {direct ? "Connect to gateway" : "Sign in"}
            </h1>
            <p className="text-sm text-muted-foreground">
              {direct
                ? "Enter your gateway URL and token."
                : "Enter your instance URL and credentials to get started."}
            </p>
          </div>

          <form onSubmit={handleLogin} className="space-y-5">
            {direct ? (<>
            {/* Direct mode: Gateway URL + Token */}
            <div className="space-y-2">
              <label className="text-sm font-medium text-foreground">Gateway URL</label>
              <input
                className={inputCls}
                placeholder="wss://gateway.example.com"
                value={form.url}
                onChange={(e) => set("url", e.target.value)}
                autoFocus
              />
            </div>

            <div className="space-y-2">
              <label className="text-sm font-medium text-foreground">Token</label>
              <div className="relative">
                <input
                  className={inputCls + " pr-11 font-mono"}
                  placeholder="Gateway auth token"
                  type={showPassword ? "text" : "password"}
                  value={form.token}
                  onChange={(e) => set("token", e.target.value)}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>
            </>) : (<>
            {/* Easy auth mode: username and password */}
            <div className="space-y-2">
              <label htmlFor="login-username" className="text-sm font-medium text-foreground">Username</label>
              <input
                id="login-username"
                name="username"
                autoComplete="username"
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
                  className={inputCls + " pr-11"}
                  placeholder="Enter your password"
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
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
                <div className="space-y-2 pt-4">
                  <label className="text-sm font-medium text-foreground">Session Key</label>
                  <input
                    className="w-full h-11 rounded-lg border border-border bg-background px-3.5 text-sm text-foreground placeholder:text-muted-foreground outline-none transition-colors focus:border-primary focus:ring-2 focus:ring-primary/20"
                    placeholder="team-agent-main"
                    value={form.sessionKey}
                    onChange={(e) => set("sessionKey", e.target.value)}
                  />
                </div>
                <div className="space-y-2">
                  <label className="text-sm font-medium text-foreground">Language</label>
                  <input
                    className="w-full h-11 rounded-lg border border-border bg-background px-3.5 text-sm text-foreground placeholder:text-muted-foreground outline-none transition-colors focus:border-primary focus:ring-2 focus:ring-primary/20"
                    placeholder="English"
                    value={form.language}
                    onChange={(e) => set("language", e.target.value)}
                  />
                </div>
              </div>
            )}
            </>)}

            {!direct && !gatewayReachable && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-300/60 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
                <div className="min-w-0 space-y-1.5">
                  <p>Your instance is still waking up. You can sign in now and we&rsquo;ll keep trying to connect, it can take up to 10 minutes.</p>
                  {/* Spinning for as long as the note is up, not just while a
                      probe is in flight: a request that answers in a couple of
                      hundred milliseconds every ten seconds is invisible, and a
                      still icon on a panel claiming to be trying reads as
                      stuck. It stops when the note goes, which is the point it
                      has something to report. */}
                  <p className="flex items-center gap-1.5 text-xs opacity-80">
                    <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden="true" />
                    Checking your instance&hellip;
                  </p>
                  {showSlowNotice && (
                    <p
                      className="text-xs opacity-80 animate-in fade-in duration-700 motion-reduce:animate-none"
                      aria-live="polite"
                    >
                      Your instance may be updating, or restarting. You&rsquo;ll be connected as soon as it is back online.
                    </p>
                  )}
                </div>
              </div>
            )}

            {/* Sign in button */}
            <button
              type="submit"
              disabled={isLoggingIn || isConnecting || !canSubmit}
              className="w-full h-11 rounded-lg bg-foreground text-background text-sm font-semibold hover:opacity-90 transition-opacity disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-2"
            >
              {(isLoggingIn || isConnecting) && <Loader2 className="w-4 h-4 animate-spin" />}
              {isLoggingIn ? "Signing in…" : isConnecting ? "Connecting…" : direct ? "Connect" : "Sign in"}
            </button>

            {hasError && <ErrorDetail error={displayError} />}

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
