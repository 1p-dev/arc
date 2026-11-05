import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { ReauthProof } from "@/gateway/backupContracts";
import { PLATFORM_REAUTH_ERROR_WORDS } from "@/gateway/backupWords";
import { createPlayerOneAuthApi } from "@/gateway/playerOneAuthApi";
import { getPlayerOneAuthUrl } from "@/gateway/settings";
import { awaitPlatformReauth, preparePlatformReauth } from "@/lib/platform-reauth";
import { usesPlatformSignIn } from "@/lib/platform-sign-in";

export interface ReauthAsk {
  title: string;
  /** What is about to happen. The dialog adds how to confirm it, which depends on how this installation signs in. */
  description: string;
  confirmLabel: string;
}

type SignInMode = "password" | "platform";

type SignInPhase = { phase: "idle" } | { phase: "waiting" } | { phase: "failed"; message: string };

/** The name the sign-in window opens under, so a second attempt reuses it rather than opening another. */
const SIGN_IN_WINDOW = "player-one-reauth";
const SIGN_IN_WINDOW_FEATURES = "popup,width=480,height=720";

let signInModeLoad: Promise<SignInMode> | null = null;

/**
 * How this installation signs people in, read once per page from the public
 * gateway status. An answer without the sign-in methods (the runtime could not
 * be reached) is not kept, so the next dialog asks again.
 */
function loadSignInMode(): Promise<SignInMode> {
  signInModeLoad ??= createPlayerOneAuthApi(getPlayerOneAuthUrl(), () => "")
    .gatewayStatus()
    .then((status) => {
      if (!status.signIn) signInModeLoad = null;
      return usesPlatformSignIn(status.signIn) ? "platform" : "password";
    });
  return signInModeLoad;
}

/** Test seam: forget the sign-in mode read for this page. */
export function resetSignInModeForTests(): void {
  signInModeLoad = null;
}

/**
 * The re-check before the steps that move data or secrets: a backup with
 * secrets, a full backup, a move code and every restore. Where the
 * installation has passwords it asks for the signed-in administrator's
 * password again; where it signs people in through Player One, nobody has a
 * password here, so it asks them to sign in again in a window of its own
 * (lib/platform-reauth.ts, #88). Either proof goes to the runtime with that one
 * request and is not kept here.
 *
 * `ask()` resolves with the proof, or null when the operator cancels.
 */
export function useReauthCheck(): [ReactNode, (ask: ReauthAsk) => Promise<ReauthProof | null>] {
  const [pending, setPending] = useState<ReauthAsk | null>(null);
  const [mode, setMode] = useState<SignInMode | null>(null);
  const [password, setPassword] = useState("");
  const [signIn, setSignIn] = useState<SignInPhase>({ phase: "idle" });
  const resolveRef = useRef<((value: ReauthProof | null) => void) | null>(null);
  const attemptRef = useRef<AbortController | null>(null);
  const inputId = useId();

  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      attemptRef.current?.abort();
    };
  }, []);

  const finish = useCallback((value: ReauthProof | null) => {
    attemptRef.current?.abort();
    attemptRef.current = null;
    resolveRef.current?.(value);
    resolveRef.current = null;
    setPending(null);
    setPassword("");
    setSignIn({ phase: "idle" });
  }, []);

  const ask = useCallback((next: ReauthAsk) => {
    resolveRef.current?.(null);
    attemptRef.current?.abort();
    attemptRef.current = null;
    setPending(next);
    setPassword("");
    setSignIn({ phase: "idle" });
    // Read when first asked, not on mount, so a page that never asks makes no request.
    void loadSignInMode().then((loaded) => {
      if (mountedRef.current) setMode(loaded);
    });
    return new Promise<ReauthProof | null>((resolve) => {
      resolveRef.current = resolve;
    });
  }, []);

  const startSignIn = useCallback(() => {
    // Opened inside the click, which is what lets the browser open it, and
    // sent on to the gateway once the challenge is made.
    const signInWindow = window.open("", SIGN_IN_WINDOW, SIGN_IN_WINDOW_FEATURES);
    if (!signInWindow) {
      setSignIn({ phase: "failed", message: "Your browser blocked the sign-in window. Allow pop-ups for this page, then try again." });
      return;
    }
    // Nothing the window visits may reach back into this page: the answer
    // comes over the channel, so the opener is never needed.
    signInWindow.opener = null;
    attemptRef.current?.abort();
    const attempt = new AbortController();
    attemptRef.current = attempt;
    setSignIn({ phase: "waiting" });
    void (async () => {
      const prepared = await preparePlatformReauth(getPlayerOneAuthUrl());
      if (attempt.signal.aborted) return;
      if (!prepared) {
        signInWindow.close();
        setSignIn({ phase: "failed", message: "This browser can't start a secure sign-in on this page." });
        return;
      }
      // Listening before the window leaves, so even an instant answer is heard.
      const answer = awaitPlatformReauth(prepared.challenge, attempt.signal);
      signInWindow.location.href = prepared.startUrl;
      try {
        const result = await answer;
        if (result.kind === "code") {
          finish({ signIn: { code: result.code, codeVerifier: prepared.verifier } });
        } else {
          setSignIn({ phase: "failed", message: PLATFORM_REAUTH_ERROR_WORDS[result.error] });
        }
      } catch (error) {
        if (attempt.signal.aborted) return;
        setSignIn({ phase: "failed", message: error instanceof Error ? error.message : "The sign-in didn't finish. Try again." });
      }
    })();
  }, [finish]);

  const waiting = mode === "platform" && signIn.phase === "waiting";

  const dialog = (
    <Dialog open={pending !== null} onOpenChange={(open) => { if (!open) finish(null); }}>
      <DialogContent className="max-w-md">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (mode === "platform") {
              if (!waiting) startSignIn();
            } else if (mode === "password" && password) {
              finish({ password });
            }
          }}
          className="space-y-4"
        >
          <DialogHeader>
            <DialogTitle>{pending?.title}</DialogTitle>
            <DialogDescription>
              {pending?.description}{" "}
              {mode === "platform"
                ? "To confirm it's you, sign in to Player One again in a new window."
                : mode === "password"
                  ? "Enter your password to go ahead."
                  : null}
            </DialogDescription>
          </DialogHeader>
          {waiting ? (
            <p className="text-sm text-muted-foreground" role="status">
              Sign in to Player One in the window that opened. This goes ahead once you have.
            </p>
          ) : null}
          {mode === "password" ? (
            <div className="space-y-1.5">
              <label htmlFor={inputId} className="text-xs font-medium">Your password</label>
              <Input
                id={inputId}
                type="password"
                autoComplete="current-password"
                autoFocus
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </div>
          ) : null}
          {signIn.phase === "failed" ? (
            <p role="alert" className="text-sm text-destructive">{signIn.message}</p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => finish(null)}>Cancel</Button>
            <Button type="submit" disabled={mode === null || (mode === "password" ? !password : waiting)}>
              {waiting ? "Waiting for sign-in…" : pending?.confirmLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );

  return [dialog, ask];
}
