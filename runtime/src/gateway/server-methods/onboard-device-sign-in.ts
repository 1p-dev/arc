import { completeDeviceSignIn } from "../../agents/auth-profiles/device-sign-in-store.js";
import {
  type DeviceSignInView,
  deviceSignInStatus,
  liveDeviceSignInDeps,
  OPERATOR_SIGN_IN_STARTER,
  startDeviceSignIn,
} from "../../agents/auth-profiles/device-sign-in.js";
import { recordOAuthConnectStart } from "../../agents/auth-profiles/oauth-connect-trail.js";
import { appCallerKey } from "../../apps/permissions/index.js";
import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import type { ProviderDeviceSignIn, ProviderDeviceSignInMessages } from "../../plugins/types.js";
import { afterChatUseMayHaveStarted } from "../player-one-plans-own-account.js";
import { appendSystemEntryInSessionLane } from "../system-entry.js";
import type { GatewayClient, GatewayRequestHandlerOptions, RespondFn } from "./types.js";

/**
 * The gateway's half of OAuth device-code sign-in (`agents/auth-profiles/device-sign-in.ts`).
 * `onboard.oauth.start` for a provider whose plugin exposes `deviceSignIn` answers the
 * user code, verification URL and session id; the gateway then finishes the sign-in by
 * itself, and `onboard.oauth.status` reads where it stands. A page and an agent use the
 * same two methods.
 *
 * Started from an agent's chat (the providers tool's sign_in), the code and page reach
 * the operator on a card the gateway puts in that chat (the `provider-sign-in` entry),
 * never in the agent's words, and the card is told how the sign-in ended and as whom.
 */

/** The chat card's entry type: a lifecycle keyed by `signInId` (the UI keeps its latest state). */
export const PROVIDER_SIGN_IN_ENTRY_TYPE = "provider-sign-in";

/**
 * Who a sign-in belongs to. Only the runtime's own connection may name the agent chat it starts one for (the providers
 * tool, through the loopback client); every other connection is the operator's own (the Accounts page, the command
 * line), and an app's is its own.
 */
export function deviceSignInStarter(client: GatewayClient | null | undefined, params: unknown): string {
  const raw =
    params && typeof params === "object" ? (params as { agentSessionKey?: unknown }).agentSessionKey : undefined;
  const sessionKey = typeof raw === "string" ? raw.trim() : "";
  if (client?.internal?.allowCronCreatedBy) {
    return sessionKey ? `agent:${sessionKey}` : "runtime";
  }
  // An app is the person, but not the operator's own hand: it starts and reads only its own sign-ins.
  return appCallerKey(client) ?? OPERATOR_SIGN_IN_STARTER;
}

/** The agent chat a starter names, for its card. */
function chatOf(starter: string): string | undefined {
  return starter.startsWith("agent:") ? starter.slice("agent:".length) : undefined;
}

function cardText(provider: string, view: DeviceSignInView, messages?: ProviderDeviceSignInMessages): string {
  switch (view.status) {
    case "pending":
      return (
        messages?.cardPending ??
        `A card in this chat shows the operator the code and page to sign in to ${provider}. The code is theirs to enter: do not repeat it or give a link of your own.`
      );
    case "done":
      return messages?.cardDone
        ? messages.cardDone({ login: view.login, profileId: view.profileId })
        : `The ${provider} sign-in is done: signed in as ${view.login ?? "the account the operator approved"}, connected as ${view.profileId ?? `a ${provider} account`}.`;
    default:
      return messages?.cardEnded
        ? messages.cardEnded(view.status)
        : `The ${provider} sign-in ended without an account (${view.status}).`;
  }
}

/** Records the sign-in's state on its card in the chat that started it. Never awaited: that chat's turn is waiting. */
function recordOnCard(
  sessionKey: string,
  provider: string,
  view: DeviceSignInView,
  log: GatewayRequestHandlerOptions["context"]["logGateway"],
  messages?: ProviderDeviceSignInMessages,
) {
  void appendSystemEntryInSessionLane({
    sessionKey,
    type: PROVIDER_SIGN_IN_ENTRY_TYPE,
    text: cardText(provider, view, messages),
    severity: view.status === "pending" || view.status === "done" ? "info" : "warn",
    rollupKey: `provider-sign-in:${view.sessionId}`,
    data: {
      signInId: view.sessionId,
      provider,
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

/** Starts a device sign-in. `profileId`, when it names a row of `provider`, signs that account back in. */
export async function startProviderDeviceSignIn(params: {
  provider: string;
  deviceSignIn: ProviderDeviceSignIn;
  profileId: unknown;
  starter: string;
  respond: RespondFn;
  log: GatewayRequestHandlerOptions["context"]["logGateway"];
  /** Tells listening pages the accounts changed, once a sign-in has written one. */
  onAccountChanged: () => void;
}): Promise<void> {
  const { provider, deviceSignIn } = params;
  const raw = typeof params.profileId === "string" ? params.profileId.trim() : "";
  // A reconnect names a row of this provider, or nothing.
  const originProfileId = raw.startsWith(`${provider}:`) ? raw : undefined;
  const chat = chatOf(params.starter);
  const started = await startDeviceSignIn({
    provider,
    starter: params.starter,
    ...(originProfileId ? { originProfileId } : {}),
    log: params.log,
    deps: liveDeviceSignInDeps(
      deviceSignIn,
      async (finish) => {
        const result = await completeDeviceSignIn({
          ...finish,
          provider,
          deviceSignIn,
          stateDir: resolvePlayerOneStateDir(),
        });
        if (result.ok || result.wroteProfileId) {
          params.onAccountChanged();
        }
        if (result.ok) {
          // A new sign-in to an own AI removes Player One AI, in the background (never fails this sign-in).
          afterChatUseMayHaveStarted({ profileId: result.profileId, wasRoutableForChat: !result.created });
        }
        return result;
      },
      chat ? (view) => recordOnCard(chat, provider, view, params.log, deviceSignIn.messages) : undefined,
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
  recordOAuthConnectStart({ log: params.log, provider, originProfileId });
  const { signIn } = started;
  if (chat) {
    recordOnCard(chat, provider, signIn, params.log, deviceSignIn.messages);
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
 * done (with the account and optional login), declined, expired or failed. A read of the gateway's own record: it
 * never reaches the provider, however often it is asked.
 */
export function readProviderDeviceSignIn(params: unknown, reader: string, respond: RespondFn): void {
  const raw = params && typeof params === "object" ? (params as { sessionId?: unknown }).sessionId : undefined;
  const sessionId = typeof raw === "string" ? raw.trim() : "";
  const signIn = sessionId ? deviceSignInStatus(sessionId, reader) : undefined;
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
