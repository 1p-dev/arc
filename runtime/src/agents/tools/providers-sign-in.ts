/**
 * `providers` action=sign_in and action=sign_in_status: "Sign in with GitHub" for GitHub Copilot from the chat, the
 * agent's equivalent of the button on the Accounts page (`gateway/server-methods/onboard-device-sign-in.ts`).
 *
 * The agent starts the sign-in for the chat it is in; the gateway puts GitHub's code and page on a card in that chat,
 * so the code the operator types is never one an agent wrote (security review of lane O3, finding 2). The operator
 * finishes on GitHub, where they enter the code and approve Arc for their own GitHub account: that approval is the
 * boundary the agent cannot cross. The agent never sees a token, only the sign-in's state, and reads only the
 * sign-ins its own chat started. Only from the operator's own chats, and only GitHub Copilot: every other sign-in
 * opens the provider's page in the operator's browser and comes back to the Accounts page, so it stays there.
 */

import { type LoopbackGatewayClient, withLoopbackGateway } from "../../gateway/loopback/client.js";
import { GITHUB_COPILOT_PROVIDER_ID } from "../providers/github-copilot-api.js";
import {
  describeOperatorDeviceDenial,
  type OperatorDeviceTurn,
  resolveOperatorDeviceDenial,
} from "./policy/operator-devices.js";

type SignInStart = { sessionId?: string; expiresAt?: number };
type SignInState = {
  sessionId: string;
  status: "pending" | "done" | "denied" | "expired" | "failed";
  expiresAt: number;
  profileId?: string;
  login?: string;
  error?: string;
  providerStayedOff?: boolean;
  accountStayedOff?: boolean;
  turnOnApprovalId?: string;
  turnOnCardError?: string;
};
type UsedForRow = {
  kind: string;
  label?: string;
  routable: boolean;
  held?: boolean;
  canBill?: boolean;
};

export type SignInContext = {
  /** The Accounts page's path, for the operator. */
  accountsPage: string;
  /** The chat the tool runs in: the card goes there, and its sign-ins are the ones it may read. */
  sessionKey: string;
  /** The run starting this sign-in, so any turn-on card raised on completion preserves its turn origin. */
  runId?: string;
  operatorDeviceTurn?: OperatorDeviceTurn;
  /** The caller's exec runs in a sandbox: it starts no sign-in, whose card and answers name the account. */
  sandboxed?: boolean;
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
  if (ctx.sandboxed === true) {
    return err("sandboxed", "providers action=sign_in is not available to a sandboxed session. Nothing was started.");
  }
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
  // The card is the operator's: it goes only into a chat of their own, where only they see the code.
  const denial = ctx.sessionKey
    ? resolveOperatorDeviceDenial(ctx.operatorDeviceTurn ?? { sessionKey: ctx.sessionKey })
    : "hosted-chat";
  if (denial) {
    return err(
      "operator_only",
      `A sign-in starts only from the operator's own chats, and ${ctx.sessionKey ? describeOperatorDeviceDenial(denial) : "this run has no chat to show the card in"}. Nothing was started. The operator can sign in on the Accounts page (${ctx.accountsPage}).`,
    );
  }
  const withGateway = ctx.withGateway ?? withLoopbackGateway;
  let started: SignInStart | undefined;
  try {
    const runId = ctx.runId?.trim() || ctx.operatorDeviceTurn?.runId?.trim() || "";
    started = await withGateway(
      async (client) =>
        await client.request<SignInStart>("onboard.oauth.start", {
          provider,
          agentSessionKey: ctx.sessionKey,
          ...(runId ? { agentRunId: runId } : {}),
          ...(profileId ? { profileId } : {}),
        }),
    );
  } catch (error) {
    return err("sign_in_failed", messageOf(error));
  }
  if (!started?.sessionId) {
    return err("sign_in_failed", "The sign-in did not start. Try again in a moment.");
  }
  return ok({
    signInId: started.sessionId,
    ...(started.expiresAt ? { expiresAt: new Date(started.expiresAt).toISOString() } : {}),
    note: "A card in this chat shows the operator GitHub's code and page, with Open GitHub. Tell them to open it, enter the code shown on the card and approve Arc only if GitHub's page names Arc, for the GitHub account whose Copilot they want used. Do not write the code or a link yourself: the card is the one to follow. Arc finishes by itself once they approve; read where it stands with providers(action=sign_in_status, signInId). The code lasts about fifteen minutes. Never ask for their GitHub password or a token.",
  });
}

function usesNote(rows: UsedForRow[] | undefined, chatEndsTrial: boolean): string {
  if (rows && chatEndsTrial && rows.some((row) => row.kind === "chat" && !row.routable)) {
    return `Chat on it stays off for now, because switching it on ends the operator's Player One free trial. Call providers(action=use_for, profileId, kinds: ["chat"]) now: it asks them on a card in this chat. ${usesNote(rows, false)}`;
  }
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
  let chatEndsTrial = false;
  try {
    ({ state, usedFor, chatEndsTrial } = await withGateway(async (client) => {
      // Read as this chat: only the sign-ins it started answer.
      const read = await client.request<SignInState>("onboard.oauth.status", {
        sessionId: signInId,
        agentSessionKey: ctx.sessionKey,
      });
      const uses =
        read.status === "done" && read.profileId
          ? await client
              .request<{ rows?: UsedForRow[]; chatEndsTrial?: true }>("providers.usedFor", {
                profileId: read.profileId,
              })
              .catch(() => undefined)
          : undefined;
      return { state: read, usedFor: uses?.rows, chatEndsTrial: uses?.chatEndsTrial === true };
    }));
  } catch (error) {
    return err("not_found", messageOf(error));
  }
  const base = { signInId, signIn: state.status };
  switch (state.status) {
    case "pending":
      return ok({
        ...base,
        expiresAt: new Date(state.expiresAt).toISOString(),
        note: "Waiting for the operator to enter the code from the card on GitHub and approve Arc. Ask again in a little while, not in a loop.",
      });
    case "done": {
      const providerStayedOff = state.providerStayedOff === true;
      const accountStayedOff = state.accountStayedOff === true;
      const stayedOff = providerStayedOff || accountStayedOff;
      const whatStayedOff =
        providerStayedOff && accountStayedOff
          ? "The provider and this account"
          : providerStayedOff
            ? "The provider"
            : "This account";
      const pronoun = providerStayedOff && accountStayedOff ? "them" : "it";
      const stayedOffNote = stayedOff
        ? state.turnOnApprovalId
          ? ` ${whatStayedOff} stayed off. An approval card in this chat asks the operator whether to turn ${pronoun} back on; nothing turns on until they say yes. Carry on with the rest of your work: you will be told in this chat when they answer.`
          : ` ${whatStayedOff} stayed off. The operator can turn ${pronoun} back on in Admin → Accounts & Pools (${ctx.accountsPage}).`
        : "";
      return ok({
        ...base,
        profileId: state.profileId,
        ...(state.login ? { login: state.login } : {}),
        ...(usedFor ? { usedFor } : {}),
        ...(providerStayedOff ? { providerStayedOff: true } : {}),
        ...(accountStayedOff ? { accountStayedOff: true } : {}),
        ...(state.turnOnApprovalId ? { turnOnPending: true, turnOnApprovalId: state.turnOnApprovalId } : {}),
        ...(state.turnOnCardError ? { turnOnCardError: state.turnOnCardError } : {}),
        note: stayedOff
          ? `Signed in${state.login ? ` to GitHub as ${state.login}` : ""}: the sign-in was saved as ${state.profileId ?? "a GitHub Copilot account"}. Tell the operator which GitHub account it is.${stayedOffNote} ${usesNote(usedFor, false)}`
          : `Signed in${state.login ? ` to GitHub as ${state.login}` : ""}: the account is connected as ${state.profileId ?? "a GitHub Copilot account"}, and its models are offered now. Tell the operator which GitHub account it is. ${usesNote(usedFor, chatEndsTrial)}`,
      });
    }
    default:
      return ok({
        ...base,
        ...(state.profileId ? { profileId: state.profileId } : {}),
        note: `${state.error ?? "The sign-in ended without an account."} Start a new one with providers(action=sign_in) if the operator wants to try again.`,
      });
  }
}
