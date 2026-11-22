/**
 * `providers` action=sign_in and action=sign_in_status: "Sign in with GitHub" for GitHub Copilot from the chat, the
 * agent's equivalent of the button on the Accounts page (`gateway/server-methods/onboard-copilot-sign-in.ts`).
 *
 * The agent starts the sign-in and is given the code GitHub shows the person; the operator finishes it on GitHub,
 * where they enter the code and approve Arc for their own GitHub account. That approval is the security boundary the
 * agent cannot cross: it never sees a token, only the code and the sign-in's state, and the gateway stores the account
 * itself once GitHub answers. Only GitHub Copilot signs in this way; every other sign-in opens the provider's page in
 * the operator's browser and comes back to the Accounts page, so it stays there.
 */

import { type LoopbackGatewayClient, withLoopbackGateway } from "../../gateway/loopback/client.js";
import { GITHUB_COPILOT_PROVIDER_ID } from "../providers/github-copilot-api.js";

type SignInStart = { sessionId?: string; userCode?: string; authUrl?: string; expiresAt?: number };
type SignInState = {
  sessionId: string;
  status: "pending" | "done" | "denied" | "expired" | "failed";
  userCode: string;
  verificationUri: string;
  expiresAt: number;
  profileId?: string;
  error?: string;
};
type UsedForRow = { kind: string; label?: string; routable: boolean; held?: boolean; canBill?: boolean };

export type SignInContext = {
  /** The Accounts page's path, for the operator. */
  accountsPage: string;
  /** For tests: the gateway client. */
  withGateway?: <T>(run: (client: LoopbackGatewayClient) => Promise<T>) => Promise<T>;
};

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function executeSignIn(params: Record<string, unknown>, ctx: SignInContext) {
  const provider = typeof params.provider === "string" ? params.provider.trim().toLowerCase() : "";
  const profileId = typeof params.profileId === "string" ? params.profileId.trim() : "";
  if (provider !== GITHUB_COPILOT_PROVIDER_ID) {
    return err(
      "not_supported",
      `Only GitHub Copilot signs in from the chat (provider "${GITHUB_COPILOT_PROVIDER_ID}"): its sign-in is finished on GitHub with a code. ${provider ? `${provider}'s` : "Another provider's"} sign-in is on the Accounts page (${ctx.accountsPage}), and an API key connects with action=connect.`,
    );
  }
  if (profileId && !profileId.startsWith(`${GITHUB_COPILOT_PROVIDER_ID}:`)) {
    return err(
      "invalid_params",
      `profileId signs a GitHub Copilot account back in, so it names one ('${GITHUB_COPILOT_PROVIDER_ID}:<label>', from action=list). Leave it out to add an account.`,
    );
  }
  const withGateway = ctx.withGateway ?? withLoopbackGateway;
  let started: SignInStart | undefined;
  try {
    started = await withGateway(
      async (client) =>
        await client.request<SignInStart>("onboard.oauth.start", {
          provider,
          ...(profileId ? { profileId } : {}),
        }),
    );
  } catch (error) {
    return err("sign_in_failed", messageOf(error));
  }
  if (!started?.sessionId || !started.userCode || !started.authUrl) {
    return err("sign_in_failed", "The sign-in did not start: Arc gave no code. Try again in a moment.");
  }
  return ok({
    signInId: started.sessionId,
    code: started.userCode,
    url: started.authUrl,
    ...(started.expiresAt ? { expiresAt: new Date(started.expiresAt).toISOString() } : {}),
    note: `Give the operator the link and the code: they open ${started.authUrl}, enter ${started.userCode} and approve Arc for the GitHub account whose Copilot they want used (any device will do). Arc finishes the sign-in by itself once they approve; read where it stands with providers(action=sign_in_status, signInId). The code lasts about fifteen minutes. Never ask for their GitHub password or a token: the approval on GitHub is theirs alone.`,
  });
}

function usesNote(rows: UsedForRow[] | undefined): string {
  if (!rows) {
    return "Read what it is used for with providers(action=used_for) before telling the operator.";
  }
  const held = rows.filter((row) => !row.routable && row.held === true).map((row) => row.label ?? row.kind);
  return held.length > 0
    ? `Uses that can bill start off until the operator says yes: ${held.join(", ")}. Offer providers(action=use_for) for them.`
    : "Its uses are as providers(action=used_for) lists them.";
}

export async function executeSignInStatus(params: Record<string, unknown>, ctx: SignInContext) {
  const signInId = typeof params.signInId === "string" ? params.signInId.trim() : "";
  if (!signInId) {
    return err("invalid_params", "sign_in_status needs `signInId`, from action=sign_in.");
  }
  const withGateway = ctx.withGateway ?? withLoopbackGateway;
  let state: SignInState;
  let usedFor: UsedForRow[] | undefined;
  try {
    ({ state, usedFor } = await withGateway(async (client) => {
      const read = await client.request<SignInState>("onboard.oauth.status", { sessionId: signInId });
      const rows =
        read.status === "done" && read.profileId
          ? (
              await client
                .request<{ rows?: UsedForRow[] }>("providers.usedFor", { profileId: read.profileId })
                .catch(() => undefined)
            )?.rows
          : undefined;
      return { state: read, usedFor: rows };
    }));
  } catch (error) {
    return err("not_found", messageOf(error));
  }
  const base = { signInId, signIn: state.status };
  switch (state.status) {
    case "pending":
      return ok({
        ...base,
        code: state.userCode,
        url: state.verificationUri,
        expiresAt: new Date(state.expiresAt).toISOString(),
        note: "Waiting for the operator to enter the code on GitHub and approve Arc. Ask again in a little while, not in a loop.",
      });
    case "done":
      return ok({
        ...base,
        profileId: state.profileId,
        ...(usedFor ? { usedFor } : {}),
        note: `Signed in: the account is connected as ${state.profileId ?? "a GitHub Copilot account"}, and its models are offered now. ${usesNote(usedFor)}`,
      });
    default:
      return ok({
        ...base,
        ...(state.profileId ? { profileId: state.profileId } : {}),
        note: `${state.error ?? "The sign-in ended without an account."} Start a new one with providers(action=sign_in) if the operator wants to try again.`,
      });
  }
}
