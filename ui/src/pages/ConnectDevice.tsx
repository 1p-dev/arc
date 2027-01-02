import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import { Copy, Loader2, Monitor, Puzzle, Smartphone } from "lucide-react";
import { LoginLogo, PLAYER_ONE_SURFACE, useTenantLogo } from "@/components/setup/LoginLogo";
import { GateScreen } from "@/components/setup/GateScreen";
import { Button } from "@/components/ui/button";
import { createPlayerOneAuthApi } from "@/gateway/playerOneAuthApi";
import { getPlayerOneAuthUrl, loadConfig, resolveGatewayUrl, saveConfig, sessionFrom } from "@/gateway/settings";
import { loadOrCreateDeviceIdentity } from "@/gateway/device-identity";
import { copyText } from "@/lib/copy-text";
import {
  SIDEKICK_SIGN_IN_ACK_TIMEOUT_MS,
  SIDEKICK_SIGN_IN_CODE,
  SIDEKICK_SIGN_IN_HERE,
  SIDEKICK_SIGN_IN_PROTOCOL_VERSION,
  SIDEKICK_SIGN_IN_READY,
  SIDEKICK_SIGN_IN_TAKEN,
  SIDEKICK_SIGN_IN_WAIT_MS,
  buildDeviceRedirect,
  canUseInPageSignInWindow,
  extensionIdFromRedirect,
  navigateToRedirect,
  pageOrigin,
  parseDeviceConnectQuery,
  isPhonePlatform,
  parseAppRedirect,
  platformLabel,
  readInPageExtensionMessage,
  showsCodeToPerson,
  usesInPageExtensionSignIn,
  type DeviceConnectParse,
} from "@/lib/device-connect";
import { currentReturnTo, navigateTopLevel, preparePlatformSignIn, usesPlatformSignIn } from "@/lib/platform-sign-in";

/**
 * The consent step of Sidekick's browser sign-in, for a computer running the
 * companion and for the browser extension alike.
 *
 * Sidekick opens this page in the user's own browser; the app's own auth gate
 * puts the login form in front of it when there is no session, at this URL,
 * so the query survives and the page renders once the user is through. On
 * Approve the session asks the runtime for a one-time code and hands it back
 * where the request said: a companion's loopback listener, or the address the
 * browser holds for the extension's own id. Either way it is redeemed for
 * tokens this page never sees, and nothing Sidekick needs is in this page's URL.
 * A computer with nothing listening, a server signing in from a terminal, asks
 * to come back to this page instead, and is shown its code to paste back.
 */
/**
 * What a person is told when this tab holds no sign in, which is the ordinary
 * case for a browser extension: they are signed in inside its side panel, and
 * that frame's storage belongs to the extension's origin, not to this one.
 */
/**
 * What a person is told when the instance will not take this tab's sign in.
 *
 * It is rarely what it sounds like. This instance keeps its sessions in
 * memory, so every restart, and so every deploy, voids the session of every
 * browser that has this site open, while the page goes on looking signed in
 * because its live connection runs on a device token of its own. The person
 * has done nothing wrong and there is nothing for them to find: the sign in
 * is offered here, and the approval goes on where it left off.
 */
const SESSION_EXPIRED_HERE =
  "This tab's sign in is no longer valid, which usually means the instance restarted. Sign in again here and the connection carries on; nothing else on the page changes.";

/**
 * A platform-backed installation has no password form to offer, and this
 * tab could not keep what the platform sign-in needs (storage refused, or an
 * origin with no WebCrypto). Nothing to type: the person needs another tab.
 */
const PLATFORM_SIGN_IN_NOT_STARTED =
  "This tab's sign in is no longer valid and the sign-in could not be started here. Open this link in a new browser window and try again.";

export default function ConnectDevice() {
  const [search] = useSearchParams();
  const location = useLocation();
  const ownOrigin = pageOrigin();
  const parsed: DeviceConnectParse = useMemo(() => parseDeviceConnectQuery(search, ownOrigin), [search, ownOrigin]);
  const [busy, setBusy] = useState<"approve" | "cancel" | null>(null);
  // The code, once approved, for a computer that has nothing listening here
  // and takes it from the person instead (`showsCodeToPerson`).
  const [shownCode, setShownCode] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Shown when this tab holds no Player One session: the approval needs one, and a
  // person who has one somewhere else in the browser cannot lend it here. The
  // instance's own login, on the instance's own page, rather than sending them
  // away to find it (operator, 2026-09-20, signed in and refused all the same:
  // a second tab's refresh rotates the session token and the tab that loses
  // the race keeps its gateway connection while its session token is dropped).
  const [signIn, setSignIn] = useState<{ username: string; password: string } | null>(null);

  const returnedCode = search.get("code");
  const returnedError = search.get("error");
  const activeRequest = !returnedCode && !returnedError && !shownCode ? parsed.request : undefined;
  const inPageEligible = Boolean(activeRequest && usesInPageExtensionSignIn(activeRequest, ownOrigin));
  const requestState = activeRequest?.state ?? "";
  const inPageRequestKey = inPageEligible && activeRequest ? `${activeRequest.state}|${activeRequest.redirectUri}` : "";

  const [seededInPageKey, setSeededInPageKey] = useState(inPageRequestKey);
  const [extensionPresent, setExtensionPresent] = useState(false);
  const [waitingForExtension, setWaitingForExtension] = useState(inPageEligible);
  const [inPageOutcome, setInPageOutcome] = useState<"completed" | "timed_out" | "cancelled" | null>(null);
  const extensionPresentRef = useRef(false);
  const awaitingTakenRef = useRef(false);
  const ackTimerRef = useRef<number | null>(null);

  if (seededInPageKey !== inPageRequestKey) {
    setSeededInPageKey(inPageRequestKey);
    setExtensionPresent(false);
    setWaitingForExtension(inPageEligible);
    setInPageOutcome(null);
  }

  useEffect(() => {
    extensionPresentRef.current = false;
    awaitingTakenRef.current = false;
    if (ackTimerRef.current !== null) {
      window.clearTimeout(ackTimerRef.current);
      ackTimerRef.current = null;
    }
    if (!inPageEligible || !requestState) {
      setWaitingForExtension(false);
      return;
    }
    setWaitingForExtension(true);
    let waitTimer: number | null = window.setTimeout(() => {
      waitTimer = null;
      setWaitingForExtension(false);
    }, SIDEKICK_SIGN_IN_WAIT_MS);

    const onMessage = (event: MessageEvent) => {
      const message = readInPageExtensionMessage(event, requestState, window);
      if (!message) return;
      if (message.type === SIDEKICK_SIGN_IN_HERE) {
        extensionPresentRef.current = true;
        setExtensionPresent(true);
        setWaitingForExtension(false);
        if (waitTimer !== null) {
          window.clearTimeout(waitTimer);
          waitTimer = null;
        }
        return;
      }
      if (message.type === SIDEKICK_SIGN_IN_TAKEN) {
        if (!awaitingTakenRef.current) return;
        awaitingTakenRef.current = false;
        if (ackTimerRef.current !== null) {
          window.clearTimeout(ackTimerRef.current);
          ackTimerRef.current = null;
        }
        setBusy(null);
        setInPageOutcome("completed");
      }
    };

    window.addEventListener("message", onMessage);
    if (canUseInPageSignInWindow(window)) {
      window.postMessage(
        { type: SIDEKICK_SIGN_IN_READY, v: SIDEKICK_SIGN_IN_PROTOCOL_VERSION, state: requestState },
        window.location.origin,
      );
    }

    return () => {
      window.removeEventListener("message", onMessage);
      if (waitTimer !== null) {
        window.clearTimeout(waitTimer);
      }
      if (ackTimerRef.current !== null) {
        window.clearTimeout(ackTimerRef.current);
        ackTimerRef.current = null;
      }
      awaitingTakenRef.current = false;
    };
  }, [inPageEligible, requestState, inPageRequestKey]);

  // The browser is back from its own approval: the extension that opened this
  // tab reads the code from the address bar and closes the tab, so all this
  // page owes the person is a line saying they may close it themselves. It is
  // shown before anything is parsed, because a return carries no request.
  if (returnedCode || returnedError) {
    return (
      <ConsentCard title={returnedCode ? "Sidekick is signing in" : "This sign in was not finished"}>
        <p className="text-sm text-muted-foreground">
          {returnedCode
            ? "You can close this tab. If Sidekick does not come back, open its panel and sign in again. Never send anyone the address of this page."
            : "Nothing was granted. Open the Sidekick panel and sign in again when you are ready."}
        </p>
      </ConsentCard>
    );
  }

  if (inPageOutcome === "completed") {
    return (
      <ConsentCard title="Sidekick is signing in">
        <p className="text-sm text-muted-foreground">Sidekick is signing in. You can close this tab.</p>
      </ConsentCard>
    );
  }

  if (inPageOutcome === "timed_out") {
    return (
      <ConsentCard title="This sign in was not finished">
        <p className="text-sm text-muted-foreground">This sign-in did not finish. Start again from Sidekick.</p>
      </ConsentCard>
    );
  }

  if (inPageOutcome === "cancelled") {
    return (
      <ConsentCard title="This sign in was not finished">
        <p className="text-sm text-muted-foreground">
          This sign in was not finished. Nothing was granted. Open the Sidekick panel and sign in again when you are
          ready.
        </p>
      </ConsentCard>
    );
  }

  if (shownCode && parsed.request) {
    return <ShownCode code={shownCode} deviceName={parsed.request.deviceName} />;
  }

  if (!parsed.request) {
    return (
      <ConsentCard title="This connection request is not valid">
        <p className="text-sm text-muted-foreground">{parsed.reason}</p>
        <p className="text-sm text-muted-foreground">Start the connection again from Sidekick.</p>
      </ConsentCard>
    );
  }

  const { state, codeChallenge, redirectUri, deviceName, platform } = parsed.request;
  const isExtension = platform === "browser";
  // The Sidekick app on a phone, coming back to its own address: it is a chat app there, not a way into the phone.
  const isPhoneApp = isPhonePlatform(platform) && parseAppRedirect(redirectUri) !== null;
  const extensionId = extensionIdFromRedirect(redirectUri);
  const showsCode = showsCodeToPerson(parsed.request, ownOrigin);

  function leaveTo(params: Record<string, string>): boolean {
    const target = buildDeviceRedirect(redirectUri, params, ownOrigin);
    if (!target) {
      // parseDeviceConnectQuery already refused anything else, so this is
      // unreachable rather than routine -- and it stays a refusal, not a
      // navigation, if it ever becomes reachable.
      setError("Sidekick asked to be sent somewhere that is neither this computer nor this browser.");
      return false;
    }
    navigateToRedirect(target);
    return true;
  }

  /**
   * Offer the sign-in here, this tab holding none the instance will take.
   *
   * On a platform-backed installation that is the platform's own flow, with
   * this exact URL (query and all) as the place to come back to, so the
   * approval goes on where it left off once the person is through. On every
   * other installation it is the password form below.
   */
  async function offerSignIn(): Promise<void> {
    const authBaseUrl = getPlayerOneAuthUrl();
    const status = await createPlayerOneAuthApi(authBaseUrl, () => "").gatewayStatus();
    if (usesPlatformSignIn(status.signIn)) {
      const startUrl = await preparePlatformSignIn({ authBaseUrl, returnTo: currentReturnTo(location) });
      if (startUrl) navigateTopLevel(startUrl);
      else setError(PLATFORM_SIGN_IN_NOT_STARTED);
      return;
    }
    setError(SESSION_EXPIRED_HERE);
    setSignIn({ username: "", password: "" });
  }

  function deliverCodeInPage(code: string): void {
    if (!code || !canUseInPageSignInWindow(window)) {
      awaitingTakenRef.current = false;
      setBusy(null);
      setInPageOutcome("timed_out");
      return;
    }
    awaitingTakenRef.current = true;
    if (ackTimerRef.current !== null) {
      window.clearTimeout(ackTimerRef.current);
    }
    ackTimerRef.current = window.setTimeout(() => {
      ackTimerRef.current = null;
      if (!awaitingTakenRef.current) return;
      awaitingTakenRef.current = false;
      setBusy(null);
      setInPageOutcome("timed_out");
    }, SIDEKICK_SIGN_IN_ACK_TIMEOUT_MS);
    window.postMessage(
      { type: SIDEKICK_SIGN_IN_CODE, v: SIDEKICK_SIGN_IN_PROTOCOL_VERSION, state, code },
      window.location.origin,
    );
  }

  async function approve() {
    if (waitingForExtension) return;
    setBusy("approve");
    setError(null);
    try {
      const config = loadConfig();
      // A browser extension frames this site in its side panel, and a framed
      // page's storage is partitioned under the extension's own origin. So a
      // person can be signed in there and hold nothing here, in the ordinary
      // tab this approval opens in, and the instance answers the request 401
      // (operator, 2026-09-20). Say that, rather than the status code.
      if (!config.sidecarToken.trim()) {
        await offerSignIn();
        setBusy(null);
        return;
      }
      const useInPage = inPageEligible && extensionPresentRef.current;
      const api = createPlayerOneAuthApi(getPlayerOneAuthUrl(), () => config.sidecarToken);
      const { code } = await api.createDeviceCode({
        state,
        codeChallenge,
        redirectUri,
        deviceName,
        platform,
        ...(useInPage ? { takenInPage: true } : {}),
      });
      if (useInPage) {
        deliverCodeInPage(code);
        return;
      }
      if (showsCode) {
        setShownCode(code);
        setBusy(null);
        return;
      }
      if (!leaveTo({ code, state })) {
        setBusy(null);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      const stale = /\b401\b/.test(message);
      if (stale) await offerSignIn();
      else setError(message || (isPhoneApp ? "Could not connect this phone." : "Could not connect this computer."));
      setBusy(null);
    }
  }

  /**
   * The instance's own login, on the instance's own page. It stores the
   * session exactly as the setup form does, then goes straight on with the
   * approval the person came here for.
   */
  async function signInAndApprove(event: FormEvent) {
    event.preventDefault();
    if (!signIn || waitingForExtension) return;
    setBusy("approve");
    setError(null);
    try {
      const { deviceId } = await loadOrCreateDeviceIdentity();
      const api = createPlayerOneAuthApi(getPlayerOneAuthUrl(), () => "");
      const login = await api.login(signIn.username, signIn.password, deviceId);
      const config = loadConfig();
      saveConfig({
        ...config,
        url: resolveGatewayUrl(login.gatewayUrl),
        token: "",
        bootstrapToken: login.bootstrapToken ?? "",
        ...sessionFrom(login),
      });
      setSignIn(null);
      setBusy(null);
      await approve();
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      setError(/\b401\b/.test(message) ? "That username and password were not accepted." : message || "Could not sign in.");
      setBusy(null);
    }
  }

  function cancel() {
    if (inPageEligible && extensionPresentRef.current) {
      setError(null);
      if (canUseInPageSignInWindow(window)) {
        window.postMessage(
          { type: SIDEKICK_SIGN_IN_CODE, v: SIDEKICK_SIGN_IN_PROTOCOL_VERSION, state, error: "access_denied" },
          window.location.origin,
        );
      }
      setInPageOutcome("cancelled");
      return;
    }
    setBusy("cancel");
    setError(null);
    if (!leaveTo({ error: "access_denied", state })) {
      setBusy(null);
    }
  }

  return (
    <ConsentCard
      title={
        showsCode
          ? // The name is whatever asked, so it stays out of the title.
            "Connect another computer?"
          : isExtension
            ? `Connect Sidekick in ${deviceName}?`
            : `Connect Sidekick on ${deviceName}?`
      }
    >
      {showsCode ? (
        // This computer is not the one in front of the person: it asked from a
        // terminal and its code is carried here by hand, which is what a
        // phishing message asks a person to do. So it says what to check.
        <p className="text-sm text-muted-foreground">
          This lets agents on this instance reach another computer. Approve only if you just ran{" "}
          <code className="font-mono text-foreground">sidekick login</code> there yourself. If someone sent you here, or
          you did not start this, choose Cancel.
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">
          {isExtension
            ? extensionPresent
              ? "This lets agents on this instance reach this browser, under the access you choose in Sidekick. Approve only if you just started this in Sidekick yourself. If someone sent you here, choose Cancel."
              : "This lets agents on this instance reach this browser, under the access you choose in Sidekick. Approve only if you just started this in Sidekick yourself. If someone sent you here, choose Cancel. Never send anyone the address of this page."
            : isPhoneApp
              ? "This signs the Sidekick app on this phone in to this instance as you, so you can chat with your agents there. Approve only if you just started this in Sidekick yourself. If someone sent you here, choose Cancel. Never send anyone the address of this page."
              : "This lets agents on this instance reach this computer, under the mode you choose in Sidekick. Approve only if you just started this in Sidekick yourself. If someone sent you here, choose Cancel. Never send anyone the address of this page."}
        </p>
      )}
      <div className="space-y-1 rounded-lg bg-muted/50 px-3 py-2 text-sm text-foreground">
        <div className="flex items-center gap-2">
          {isExtension ? (
            <Puzzle className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          ) : isPhonePlatform(platform) ? (
            <Smartphone className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          ) : (
            <Monitor className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          )}
          <span className="truncate">{deviceName}</span>
          <span className="ml-auto shrink-0 text-xs text-muted-foreground">{platformLabel(platform)}</span>
        </div>
        {extensionId ? (
          // The name above is whatever asked; this is the id the browser holds
          // that address for, and the one line here a person can check against
          // their own extensions page.
          <p className="break-all font-mono text-xs text-muted-foreground">Extension {extensionId}</p>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {signIn ? (
        // The instance's own login, on the instance's own page, so the person
        // finishes what they came for rather than going to look for it.
        <form className="space-y-3" onSubmit={(event) => void signInAndApprove(event)}>
          <div className="space-y-1">
            <label className="text-sm text-foreground" htmlFor="connect-username">
              Username
            </label>
            <input
              id="connect-username"
              className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
              autoComplete="username"
              value={signIn.username}
              onChange={(event) => setSignIn({ ...signIn, username: event.target.value })}
            />
          </div>
          <div className="space-y-1">
            <label className="text-sm text-foreground" htmlFor="connect-password">
              Password
            </label>
            <input
              id="connect-password"
              type="password"
              className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
              autoComplete="current-password"
              value={signIn.password}
              onChange={(event) => setSignIn({ ...signIn, password: event.target.value })}
            />
          </div>
          <div className="flex gap-3">
            <Button type="submit" className="flex-1" disabled={busy !== null || waitingForExtension}>
              {busy === "approve" || waitingForExtension ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : null}
              {waitingForExtension ? "Checking for Sidekick…" : "Sign in and approve"}
            </Button>
            <Button type="button" variant="outline" className="flex-1" onClick={cancel} disabled={busy !== null}>
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex gap-3">
          <Button className="flex-1" onClick={() => void approve()} disabled={busy !== null || waitingForExtension}>
            {busy === "approve" || waitingForExtension ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : null}
            {waitingForExtension ? "Checking for Sidekick…" : "Approve"}
          </Button>
          <Button variant="outline" className="flex-1" onClick={cancel} disabled={busy !== null}>
            Cancel
          </Button>
        </div>
      )}
    </ConsentCard>
  );
}

/**
 * The code for a computer that signs in from a terminal, in place of the line
 * the extension's return shows. The person carries it there by hand, so it
 * says where it goes and that it goes nowhere else: the runtime grants such a
 * code a node pairing alone, because a code a person can read is meant for less. The computer's name is what it chose to call itself, so it is
 * quoted rather than read into the sentence.
 */
function ShownCode({ code, deviceName }: { code: string; deviceName: string }) {
  return (
    <ConsentCard title="Your sign-in code">
      <p className="text-sm text-muted-foreground">
        Paste it into the terminal on {`\u201C${deviceName}\u201D`} where you ran{" "}
        <code className="font-mono text-foreground">sidekick login</code>. It works once, for five minutes, so never give
        it to anyone else.
      </p>
      <div className="flex min-w-0 items-center gap-2">
        <code
          className="min-w-0 flex-1 break-all rounded-md border border-border bg-muted/40 px-2.5 py-1.5 font-mono text-[13px] text-foreground"
          aria-label="Sign-in code"
          translate="no"
        >
          {code}
        </code>
        <Button type="button" size="sm" variant="outline" className="shrink-0" onClick={() => copyText(code, "Code")}>
          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
          Copy
        </Button>
      </div>
    </ConsentCard>
  );
}

function ConsentCard({ title, children }: { title: string; children: ReactNode }) {
  const [tenantLogo, dropTenantLogo] = useTenantLogo();
  return (
    <GateScreen contentClassName="max-w-md">
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="flex justify-center px-8 py-6" style={{ backgroundColor: PLAYER_ONE_SURFACE }}>
          <LoginLogo className="h-6 !self-center" tenantLogo={tenantLogo} onTenantLogoError={dropTenantLogo} />
        </div>
        <div className="space-y-4 p-8">
          <h1 className="text-lg font-semibold text-foreground">{title}</h1>
          {children}
        </div>
      </div>
    </GateScreen>
  );
}
