import { completeCopilotSignIn } from "../../agents/auth-profiles/copilot-device-sign-in-store.js";
import {
  type CopilotSignInView,
  copilotSignInStatus,
  liveCopilotSignInDeps,
  OPERATOR_SIGN_IN_STARTER,
  startCopilotSignIn,
} from "../../agents/auth-profiles/copilot-device-sign-in.js";
import { recordOAuthConnectStart } from "../../agents/auth-profiles/oauth-connect-trail.js";
import { GITHUB_COPILOT_PROVIDER_ID } from "../../agents/providers/github-copilot-api.js";
import { appConnectionOf } from "../../apps/permissions/index.js";
import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import { appendSystemEntryInSessionLane } from "../system-entry.js";
import type { GatewayClient, GatewayRequestHandlerOptions, RespondFn } from "./types.js";

/**
 * The gateway's half of "Sign in with GitHub" for GitHub Copilot (`agents/auth-profiles/copilot-device-sign-in.ts`).
 * `onboard.oauth.start` for github-copilot answers the code the person enters on GitHub and a session id; the gateway
 * then finishes the sign-in by itself, and `onboard.oauth.status` reads where it stands. A page and an agent use the
 * same two methods.
 *
 * Started from an agent's chat (the providers tool's sign_in), the code and GitHub's page reach the operator on a card
 * the gateway puts in that chat (the `provider-sign-in` entry), never in the agent's words, and the card is told how
 * the sign-in ended and as whom (security review of lane O3, finding 2).
 */

/** The chat card's entry type: a lifecycle keyed by `signInId` (the UI keeps its latest state). */
export const PROVIDER_SIGN_IN_ENTRY_TYPE = "provider-sign-in";

/**
 * Who a sign-in belongs to. Only the runtime's own connection may name the agent chat it starts one for (the providers
 * tool, through the loopback client); every other connection is the operator's own (the Accounts page, the command
 * line), and an app's is its own.
 */
export function copilotSignInStarter(client: GatewayClient | null | undefined, params: unknown): string {
  const raw =
    params && typeof params === "object" ? (params as { agentSessionKey?: unknown }).agentSessionKey : undefined;
  const sessionKey = typeof raw === "string" ? raw.trim() : "";
  if (client?.internal?.allowCronCreatedBy) {
    return sessionKey ? `agent:${sessionKey}` : "runtime";
  }
  // An app is the person, but not the operator's own hand: it starts and reads only its own sign-ins.
  const app = appConnectionOf(client);
  if (app) {
    return `app:${app.source}:${app.name}`;
  }
  return OPERATOR_SIGN_IN_STARTER;
}

/** The agent chat a starter names, for its card. */
function chatOf(starter: string): string | undefined {
  return starter.startsWith("agent:") ? starter.slice("agent:".length) : undefined;
}

function cardText(view: CopilotSignInView): string {
  switch (view.status) {
    case "pending":
      return "A card in this chat shows the operator GitHub's code and page to sign in to GitHub Copilot. The code is theirs to enter: do not repeat it or give a link of your own.";
    case "done":
      return `The GitHub Copilot sign-in is done: signed in to GitHub as ${view.login ?? "the account the operator approved"}, connected as ${view.profileId ?? "a GitHub Copilot account"}.`;
    default:
      return `The GitHub Copilot sign-in ended without an account (${view.status}).`;
  }
}

/** Records the sign-in's state on its card in the chat that started it. Never awaited: that chat's turn is waiting. */
function recordOnCard(
  sessionKey: string,
  view: CopilotSignInView,
  log: GatewayRequestHandlerOptions["context"]["logGateway"],
) {
  void appendSystemEntryInSessionLane({
    sessionKey,
    type: PROVIDER_SIGN_IN_ENTRY_TYPE,
    text: cardText(view),
    severity: view.status === "pending" || view.status === "done" ? "info" : "warn",
    rollupKey: `provider-sign-in:${view.sessionId}`,
    data: {
      signInId: view.sessionId,
      provider: GITHUB_COPILOT_PROVIDER_ID,
      status: view.status,
      expiresAt: view.expiresAt,
      ...(view.status === "pending" ? { userCode: view.userCode, verificationUri: view.verificationUri } : {}),
      ...(view.login ? { login: view.login } : {}),
      ...(view.profileId ? { profileId: view.profileId } : {}),
      ...(view.error ? { error: view.error } : {}),
    },
    idempotencyKey: `provider-sign-in:${view.sessionId}:${view.status}`,
  }).catch((error: unknown) => {
    log?.warn?.(`evt=provider-sign-in-card-unrecorded error=${error instanceof Error ? error.name : "error"}`);
  });
}

/** Starts a sign-in. `profileId`, when it names a Copilot row, signs that account back in. */
export async function startCopilotDeviceSignIn(params: {
  profileId: unknown;
  starter: string;
  respond: RespondFn;
  log: GatewayRequestHandlerOptions["context"]["logGateway"];
  /** Tells listening pages the accounts changed, once a sign-in has written one. */
  onAccountChanged: () => void;
}): Promise<void> {
  const raw = typeof params.profileId === "string" ? params.profileId.trim() : "";
  // A reconnect names a row of this provider, or nothing.
  const originProfileId = raw.startsWith(`${GITHUB_COPILOT_PROVIDER_ID}:`) ? raw : undefined;
  const chat = chatOf(params.starter);
  const started = await startCopilotSignIn({
    starter: params.starter,
    ...(originProfileId ? { originProfileId } : {}),
    log: params.log,
    deps: liveCopilotSignInDeps(
      async (finish) => {
        const result = await completeCopilotSignIn({ ...finish, stateDir: resolvePlayerOneStateDir() });
        if (result.ok || result.wroteProfileId) {
          params.onAccountChanged();
        }
        return result;
      },
      chat ? (view) => recordOnCard(chat, view, params.log) : undefined,
    ),
  });
  if (!started.ok) {
    params.respond(false, undefined, {
      code: "onboard_oauth_failed",
      message: started.error,
      details: { reason: "start_failed" },
    });
    return;
  }
  recordOAuthConnectStart({ log: params.log, provider: GITHUB_COPILOT_PROVIDER_ID, originProfileId });
  const { signIn } = started;
  if (chat) {
    recordOnCard(chat, signIn, params.log);
  }
  params.respond(true, {
    authUrl: signIn.verificationUri,
    sessionId: signIn.sessionId,
    flowType: "device",
    userCode: signIn.userCode,
    expiresAt: signIn.expiresAt,
  });
}

/**
 * The state of a sign-in by its session id, for the starter that started it or the operator: waiting for the code,
 * done (with the account and the GitHub login), declined, expired or failed. A read of the gateway's own record: it
 * never reaches GitHub, however often it is asked.
 */
export function readCopilotDeviceSignIn(params: unknown, reader: string, respond: RespondFn): void {
  const raw = params && typeof params === "object" ? (params as { sessionId?: unknown }).sessionId : undefined;
  const sessionId = typeof raw === "string" ? raw.trim() : "";
  const signIn = sessionId ? copilotSignInStatus(sessionId, reader) : undefined;
  if (!signIn) {
    respond(false, undefined, {
      code: "onboard_oauth_failed",
      message: "No sign-in with that id is waiting here: it ended long ago, Arc restarted, or it was never started.",
      details: { reason: "session_expired" },
    });
    return;
  }
  respond(true, signIn);
}
