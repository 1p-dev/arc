import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import qrcode from "qrcode-generator";
import { Loader2, RefreshCw, Smartphone } from "lucide-react";
import { GateScreen } from "@/components/setup/GateScreen";
import { Button } from "@/components/ui/button";
import { createPlayerOneAuthApi, PlayerOneAuthHttpError, type DeviceCodeStatus } from "@/gateway/playerOneAuthApi";
import { getPlayerOneAuthUrl, loadConfig } from "@/gateway/settings";
import { DEVICE_CONNECT_APP_LINK_REDIRECT, pageOrigin, sidekickSignInLink } from "@/lib/device-connect";

/**
 * "Sign in a phone": a QR code the Sidekick phone app scans to sign in as the
 * person looking at this page, with no password on the phone.
 *
 * It is the phone's browser sign-in turned round. There the phone makes the
 * PKCE verifier, opens `/connect-device`, and this instance hands a one-time
 * code back to the app's own address. Here the page, already signed in, makes
 * the verifier itself, asks the same route for a code bound to its challenge
 * (`POST /api/auth/device-code`, the phone app's redirect and platform, and
 * `approveAfterClaim`), and shows both in the code.
 *
 * A picture can be passed on, so holding the code is not enough: the first
 * phone that redeems it at `/api/auth/device-exchange` only claims it, and is
 * shown six digits. This page asks `/api/auth/device-code/status` every two
 * seconds, shows that phone's name, kind and the same digits, and the person
 * approves it or says it is not theirs (`/api/auth/device-code/decide`). A
 * second phone with the same picture burns the code. The sign-in is bound to
 * the phone that claimed it.
 *
 * The code lasts five minutes, is used once, is drawn only on request, and is
 * never logged or put in the address bar. "New code" and leaving the page take
 * it back on the instance (`/api/auth/device-code/withdraw`) unless a phone was
 * already approved. After an approval the page keeps asking until the phone
 * has used the code.
 *
 * The link is `https://1p.dev/sidekick-app/sign-in#url=<this origin>&code=<code>&verifier=<verifier>`
 * (`sidekickSignInLink`). A verified https link, not the custom scheme
 * `dev.1p.sidekick:` it replaced, which another Android app could claim; the
 * code and verifier after the `#`, so no web server receives them, 1p.dev's
 * included, when a phone without the app opens it there. The phone's camera
 * app opens it in Sidekick; Sidekick's own "Scan a QR code" reads it too
 * (`parse_sign_in_link` in the Sidekick Mobile engine), in apps from before the
 * change as well. The phone still redeems the code at this instance, which it
 * is named by `url`.
 */

const CODE_LIFETIME_MS = 5 * 60 * 1000;

const SESSION_ENDED = "Your sign in here has ended. Reload the page and sign in again.";

function sessionEnded(err: unknown): boolean {
  return err instanceof PlayerOneAuthHttpError && err.status === 401;
}

type Phone = "ios" | "android";

type Shown = { link: string; code: string; expiresAt: number };

function base64Url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomBase64Url(length: number): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return base64Url(bytes);
}

async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

/** The QR code as SVG cells, drawn with the page's own colours on white so any camera reads it. */
function QrCode({ text }: { text: string }) {
  const cells = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const count = qr.getModuleCount();
    const dark: string[] = [];
    for (let row = 0; row < count; row += 1) {
      for (let col = 0; col < count; col += 1) {
        if (qr.isDark(row, col)) dark.push(`M${col + 4},${row + 4}h1v1h-1z`);
      }
    }
    return { size: count + 8, path: dark.join("") };
  }, [text]);
  return (
    <svg
      viewBox={`0 0 ${cells.size} ${cells.size}`}
      className="mx-auto h-64 w-64 rounded-lg bg-white"
      role="img"
      aria-label="QR code to sign in Sidekick on your phone"
      shapeRendering="crispEdges"
    >
      <path d={cells.path} fill="#000" />
    </svg>
  );
}

export default function ConnectPhone() {
  const [phone, setPhone] = useState<Phone | null>(null);
  const [shown, setShown] = useState<Shown | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // The phone that scanned the code, waiting for this page's answer; then the outcome.
  const [status, setStatus] = useState<DeviceCodeStatus | null>(null);
  const [refused, setRefused] = useState(false);
  // This page approved the phone: it keeps asking until the phone has used the code.
  const [approved, setApproved] = useState(false);
  const [deciding, setDeciding] = useState(false);
  // The session this page is signed in with ended while it was asking.
  const [signedOut, setSignedOut] = useState(false);
  // The session token is read on every call: the tab refreshes it while the
  // page is open, and the one it replaces stops working at once.
  const api = useMemo(() => createPlayerOneAuthApi(getPlayerOneAuthUrl(), () => loadConfig().sidecarToken), []);

  // The code on show and whether a phone was approved for it, for taking it
  // back on "New code" and when the page is left.
  const live = useRef<{ code: string; approved: boolean } | null>(null);
  const withdraw = useCallback(() => {
    const current = live.current;
    live.current = null;
    // Best effort: a code not taken back still runs out in five minutes.
    if (current && !current.approved) {
      void Promise.resolve()
        .then(() => api.withdrawDeviceCode(current.code))
        .catch(() => undefined);
    }
  }, [api]);
  useEffect(() => withdraw, [withdraw]);

  const make = useCallback(async (kind: Phone) => {
    withdraw();
    setBusy(true);
    setError(null);
    setShown(null);
    setStatus(null);
    setRefused(false);
    setApproved(false);
    setSignedOut(false);
    try {
      const verifier = randomBase64Url(48);
      const { code } = await api.createDeviceCode({
        state: randomBase64Url(32),
        codeChallenge: await s256(verifier),
        // The verified https address, never the custom scheme another app could claim.
        redirectUri: DEVICE_CONNECT_APP_LINK_REDIRECT,
        deviceName: kind === "ios" ? "iPhone (QR code)" : "Android phone (QR code)",
        platform: kind,
        // A picture can be passed on: the phone that scans it signs in only
        // after the person approves that phone here.
        approveAfterClaim: true,
      });
      const link = sidekickSignInLink(pageOrigin(), code, verifier);
      const madeAt = Date.now();
      live.current = { code, approved: false };
      setNow(madeAt);
      setShown({ link, code, expiresAt: madeAt + CODE_LIFETIME_MS });
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      setError(sessionEnded(err) ? SESSION_ENDED : message || "Could not make a code.");
    } finally {
      setBusy(false);
    }
  }, [api, withdraw]);

  useEffect(() => {
    if (!shown) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [shown]);

  const left = shown ? Math.max(0, Math.ceil((shown.expiresAt - now) / 1000)) : 0;
  const expired = shown !== null && left === 0;
  // Approved, the page waits for the code to be used (gone); otherwise any answer settles it.
  const settled = status?.state === "gone" || refused || signedOut || (status?.state === "approved" && !approved);

  // Asks every two seconds whether a phone has scanned the code, until there is an answer.
  useEffect(() => {
    if (!shown || expired || settled) return;
    let stopped = false;
    const ask = async () => {
      try {
        const next = await api.deviceCodeStatus(shown.code);
        // An answer asked for before the approval must not bring the question back.
        const stale = live.current?.approved && (next.state === "claimed" || next.state === "waiting");
        if (!stopped && !stale) setStatus(next);
      } catch (err) {
        // A missed poll is tried again on the next tick; an ended session is
        // not, and the page says so rather than waiting for ever.
        if (!stopped && sessionEnded(err)) {
          setSignedOut(true);
          setError(SESSION_ENDED);
        }
      }
    };
    void ask();
    const timer = setInterval(() => void ask(), 2000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [api, shown, expired, settled]);

  const decide = async (approve: boolean) => {
    if (!shown) return;
    setDeciding(true);
    try {
      await api.decideDeviceCode(shown.code, approve);
      if (approve) {
        if (live.current?.code === shown.code) live.current.approved = true;
        setApproved(true);
        setStatus({ state: "approved" });
      } else {
        live.current = null;
        setRefused(true);
      }
    } catch (err) {
      setError(sessionEnded(err) ? SESSION_ENDED : err instanceof Error ? err.message : "Could not answer.");
    } finally {
      setDeciding(false);
    }
  };
  const claimed = status?.state === "claimed" ? status : null;

  return (
    <GateScreen contentClassName="max-w-md">
      <div className="space-y-4 rounded-xl border border-border bg-card p-8">
        <h1 className="flex items-center gap-2 text-lg font-semibold text-foreground">
          <Smartphone className="h-5 w-5" aria-hidden="true" />
          Sign in a phone
        </h1>
        {!phone ? (
          <>
            <p className="text-sm text-muted-foreground">
              Sidekick on your phone signs in as you when it scans a code from this page, with no password to type.
              Which phone?
            </p>
            <div className="flex gap-2">
              {(["ios", "android"] as const).map((kind) => (
                <Button
                  key={kind}
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setPhone(kind);
                    void make(kind);
                  }}
                >
                  {kind === "ios" ? "iPhone or iPad" : "Android"}
                </Button>
              ))}
            </div>
          </>
        ) : (
          <>
            {busy && <Loader2 className="mx-auto h-6 w-6 animate-spin" aria-label="Making a code" />}
            {shown && !expired && !claimed && !settled && <QrCode text={shown.link} />}
            {shown && !expired && !claimed && !settled && (
              <p className="text-sm text-muted-foreground">
                Open Sidekick, choose <span className="text-foreground">Scan a QR code</span>, or point the phone&apos;s
                camera at it. It works once, for {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")} more,
                and the phone signs in only after you approve it here.
              </p>
            )}
            {claimed && !settled && !expired && (
              <div className="space-y-3" role="alert">
                <p className="text-sm text-foreground">
                  <span className="font-medium">{claimed.deviceName}</span> (
                  {claimed.platform === "ios" ? "iPhone or iPad" : "Android"}) scanned the code and wants to sign in
                  as you. Approve only if your phone shows this code:
                </p>
                <p
                  className="text-center font-mono text-3xl font-semibold tracking-[0.3em] text-foreground"
                  aria-label={`Confirmation code ${claimed.confirmationCode.split("").join(" ")}`}
                >
                  {claimed.confirmationCode}
                </p>
                <p className="text-sm text-muted-foreground">
                  If your phone shows other digits, or none, someone else scanned it: choose Not mine.
                </p>
                <div className="flex gap-2">
                  <Button type="button" disabled={deciding} onClick={() => void decide(true)}>
                    Approve
                  </Button>
                  <Button type="button" variant="outline" disabled={deciding} onClick={() => void decide(false)}>
                    Not mine
                  </Button>
                </div>
              </div>
            )}
            {status?.state === "approved" && !expired && (
              <p className="text-sm text-foreground">Approved. The phone is signing in now.</p>
            )}
            {approved && status?.state === "gone" && (
              <p className="text-sm text-foreground">
                The phone used the code. It is in Devices once it has signed in.
              </p>
            )}
            {(refused || (!approved && status?.state === "gone" && !expired)) && (
              <p className="text-sm text-muted-foreground">That code is spent: no phone was signed in with it.</p>
            )}
            {expired && approved && status?.state === "approved" && (
              <p className="text-sm text-muted-foreground">
                The code ran out before the phone used it. Make a new one and scan again.
              </p>
            )}
            {expired && !settled && !approved && <p className="text-sm text-muted-foreground">That code has run out.</p>}
            {error && <p className="text-sm text-destructive">{error}</p>}
            <Button type="button" variant="outline" disabled={busy} onClick={() => void make(phone)}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              New code
            </Button>
          </>
        )}
        <p className="text-sm">
          <Link to="/admin/devices" className="text-muted-foreground underline">
            Back to devices
          </Link>
        </p>
      </div>
    </GateScreen>
  );
}
