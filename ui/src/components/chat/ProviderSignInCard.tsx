import { Check, KeyRound, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { GitHubDeviceSignIn } from "@/components/setup/GitHubDeviceSignIn";
import { noticeClassName } from "@/components/ui/notice";

/**
 * "Sign in with GitHub" for GitHub Copilot, started from a chat (an agent's `providers` sign_in): the runtime's
 * `provider-sign-in` entry, drawn as a card with GitHub's code and page. The code and the link come from the gateway's
 * own entry, never from the agent's words, so the code the operator types is the one GitHub gave Arc (security review
 * of lane O3, finding 2). While it waits, the card reads the sign-in's state; the entry's later states (done, declined,
 * expired, failed) replace it, and a done one names the GitHub account it was for.
 */

const CHAT_LEFT_OFF = "Chat was left off for this account, because switching it on ends your Player One free trial.";

type Data = Record<string, unknown> | undefined;

type SignInEntry = {
  signInId: string;
  status: string;
  userCode?: string;
  verificationUri?: string;
  expiresAt?: number;
  login?: string;
  profileId?: string;
  error?: string;
  /** Chat was left off for the account, since switching it on ends the free trial. */
  chatHeldForTrial?: true;
  providerStayedOff?: boolean;
  accountStayedOff?: boolean;
};

const text = (data: Data, key: string): string | undefined => {
  const value = data?.[key];
  return typeof value === "string" && value.trim() ? value : undefined;
};

/** The entry's facts, or undefined when it does not name a sign-in. */
function readProviderSignInEntry(data: Data): SignInEntry | undefined {
  const signInId = text(data, "signInId");
  const status = text(data, "status");
  if (!signInId || !status) return undefined;
  const expiresAt = typeof data?.expiresAt === "number" ? data.expiresAt : undefined;
  return {
    signInId,
    status,
    ...(text(data, "userCode") ? { userCode: text(data, "userCode") } : {}),
    ...(text(data, "verificationUri") ? { verificationUri: text(data, "verificationUri") } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(text(data, "login") ? { login: text(data, "login") } : {}),
    ...(text(data, "profileId") ? { profileId: text(data, "profileId") } : {}),
    ...(text(data, "error") ? { error: text(data, "error") } : {}),
    ...(status === "done" && data?.chatHeldForTrial === true ? { chatHeldForTrial: true as const } : {}),
    ...(data?.providerStayedOff === true ? { providerStayedOff: true } : {}),
    ...(data?.accountStayedOff === true ? { accountStayedOff: true } : {}),
  };
}

function Line({ ok, more, children }: { ok: boolean; more?: string; children: ReactNode }) {
  const Icon = ok ? Check : X;
  return (
    <div role="status" data-provider-sign-in={ok ? "done" : "ended"} className={noticeClassName({ thread: true })}>
      <div className="flex items-start gap-2">
        <Icon aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0">
          <p className="text-foreground">{children}</p>
          {more ? <p className="mt-0.5 text-muted-foreground">{more}</p> : null}
        </div>
      </div>
    </div>
  );
}

export function ProviderSignInCard({ system }: { system: { data?: Record<string, unknown> } }) {
  const entry = readProviderSignInEntry(system.data);
  const [live, setLive] = useState<
    | {
        status: "done" | "ended";
        login?: string;
        error?: string;
        providerStayedOff?: boolean;
        accountStayedOff?: boolean;
      }
    | undefined
  >();
  if (!entry) return null;

  const done = live?.status === "done" || entry.status === "done";
  if (done) {
    const login = live?.login ?? entry.login;
    const providerStayedOff = Boolean(live?.providerStayedOff || entry.providerStayedOff);
    const accountStayedOff = Boolean(live?.accountStayedOff || entry.accountStayedOff);
    const stayedOffLine = providerStayedOff
      ? "The sign-in was saved. GitHub Copilot stayed off."
      : accountStayedOff
        ? "The sign-in was saved. This account stayed off."
        : null;
    return (
      <Line ok more={entry.chatHeldForTrial ? CHAT_LEFT_OFF : undefined}>
        {stayedOffLine ? (
          login ? (
            <>
              Signed in to GitHub as <strong>{login}</strong>. {stayedOffLine}
            </>
          ) : (
            `Signed in to GitHub. ${stayedOffLine}`
          )
        ) : login ? (
          <>
            Signed in to GitHub as <strong>{login}</strong>. GitHub Copilot is connected.
          </>
        ) : (
          "Signed in to GitHub. GitHub Copilot is connected."
        )}
      </Line>
    );
  }
  const expired = entry.expiresAt !== undefined && Date.now() >= entry.expiresAt;
  if (live?.status === "ended" || entry.status !== "pending" || expired || !entry.userCode || !entry.verificationUri) {
    return (
      <Line ok={false}>
        {live?.error ??
          entry.error ??
          "This sign-in with GitHub ended without an account. Ask for a new one to try again."}
      </Line>
    );
  }
  return (
    <div
      role="group"
      aria-label="Sign in to GitHub Copilot"
      data-provider-sign-in="pending"
      className={noticeClassName({ thread: true })}
    >
      <div className="flex items-start gap-2">
        <KeyRound aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1 space-y-3">
          <p className="font-medium text-foreground">Sign in to GitHub Copilot</p>
          <GitHubDeviceSignIn
            signIn={{
              sessionId: entry.signInId,
              userCode: entry.userCode,
              url: entry.verificationUri,
              expiresAt: entry.expiresAt ?? Date.now(),
            }}
            onDone={({ login, providerStayedOff, accountStayedOff }) =>
              setLive({
                status: "done",
                ...(login ? { login } : {}),
                ...(providerStayedOff ? { providerStayedOff: true } : {}),
                ...(accountStayedOff ? { accountStayedOff: true } : {}),
              })
            }
            onFail={(error) => setLive({ status: "ended", error })}
          />
        </div>
      </div>
    </div>
  );
}
