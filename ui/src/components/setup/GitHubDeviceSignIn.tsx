import { useEffect, useRef } from "react";
import { ExternalLink, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CopyBox } from "@/components/setup/CopyBox";
import { useGateway } from "@/gateway/hooks";

/**
 * "Sign in with GitHub" for GitHub Copilot: GitHub's device flow, Arc's second way beside a pasted token. The
 * runtime starts it (`onboard.oauth.start`, `flowType: "device"`) and answers a code; the operator enters the code on
 * GitHub and approves Arc; the runtime finishes by itself, and this panel reads where it stands
 * (`onboard.oauth.status`, a read of the runtime's own record that never reaches GitHub) until it is done or ends.
 */

/** The provider whose card offers the sign-in (the runtime's `github-copilot`). */
export const GITHUB_SIGN_IN_PROVIDER = "github-copilot";

/** How often the panel reads the sign-in's state. */
const READ_EVERY_MS = 3_000;

export type DeviceSignIn = { sessionId: string; userCode: string; url: string; expiresAt: number };

/** A device sign-in from `onboard.oauth.start`'s answer, or undefined when the answer is not one. */
export function readDeviceSignIn(payload: unknown): DeviceSignIn | undefined {
  const p = payload as { flowType?: unknown; sessionId?: unknown; userCode?: unknown; authUrl?: unknown; expiresAt?: unknown } | undefined;
  if (
    p?.flowType !== "device" ||
    typeof p.sessionId !== "string" ||
    typeof p.userCode !== "string" ||
    typeof p.authUrl !== "string" ||
    typeof p.expiresAt !== "number"
  ) {
    return undefined;
  }
  return { sessionId: p.sessionId, userCode: p.userCode, url: p.authUrl, expiresAt: p.expiresAt };
}

type SignInState = { status?: string; profileId?: string; login?: string; error?: string };

/** The account a finished sign-in wrote, and the GitHub login it was for. */
export type DeviceSignInDone = { profileId: string; login?: string };

/** The one page GitHub sends a person to with a code; a link to any other is not drawn. */
export const GITHUB_DEVICE_PAGE = "https://github.com/login/device";

interface Props {
  signIn: DeviceSignIn;
  /** The account the sign-in wrote. */
  onDone: (done: DeviceSignInDone) => void;
  /** The sign-in ended without an account, in the runtime's words. */
  onFail: (message: string) => void;
}

export function GitHubDeviceSignIn({ signIn, onDone, onFail }: Props) {
  const gw = useGateway();
  // The latest callbacks, so a re-render does not restart the reads.
  const handlers = useRef({ onDone, onFail });
  handlers.current = { onDone, onFail };

  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    const read = async () => {
      let state: SignInState | undefined;
      try {
        const res = await gw.request("onboard.oauth.status", { sessionId: signIn.sessionId });
        if (stopped) return;
        if (!res.ok) {
          handlers.current.onFail(res.error?.message ?? "The sign-in is no longer waiting here. Start it again.");
          return;
        }
        state = res.payload as SignInState | undefined;
      } catch {
        // No answer this time (a dropped connection): read again at the next turn.
      }
      if (stopped) return;
      if (state?.status === "done" && state.profileId) {
        handlers.current.onDone({ profileId: state.profileId, ...(state.login ? { login: state.login } : {}) });
        return;
      }
      if (state?.status && state.status !== "pending") {
        handlers.current.onFail(state.error ?? "The sign-in ended without an account. Start it again.");
        return;
      }
      timer = window.setTimeout(() => void read(), READ_EVERY_MS);
    };
    timer = window.setTimeout(() => void read(), READ_EVERY_MS);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [gw, signIn.sessionId]);

  const until = new Date(signIn.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return (
    <div className="space-y-4" data-github-device-sign-in>
      <ol className="list-inside list-decimal space-y-1.5 text-sm text-muted-foreground">
        <li>Open GitHub and sign in to the account whose Copilot you want to use.</li>
        <li>Enter the code below and approve Arc.</li>
        <li>Come back here: the sign-in finishes by itself.</li>
      </ol>
      <p className="text-sm leading-relaxed text-muted-foreground" data-github-device-check>
        Approve only if GitHub&apos;s page asks you to authorize <strong className="text-foreground">Arc</strong>. If it
        names another app, stop: that is not this sign-in.
      </p>
      <div className="space-y-1.5">
        <p className="text-sm font-medium text-foreground">Your code</p>
        <CopyBox text={signIn.userCode} label="Your code" />
      </div>
      {signIn.url === GITHUB_DEVICE_PAGE && (
        <Button asChild className="w-full gap-2 [@media(pointer:coarse)]:min-h-11">
          <a href={GITHUB_DEVICE_PAGE} target="_blank" rel="noopener noreferrer">
            Open GitHub
            <ExternalLink aria-hidden="true" className="h-4 w-4" />
          </a>
        </Button>
      )}
      <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none" />
        {`Waiting for you to approve Arc on GitHub. The code works until ${until}.`}
      </p>
    </div>
  );
}
