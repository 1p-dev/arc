import type { PluginRuntime } from "player-one/plugin-sdk/core";
import type { EmailAccessTokenProvider, ResolvedEmailAccount } from "../types.js";

/**
 * XOAUTH2 sign-in for an oauth2 account: the gateway owns the connection (the
 * refresh token, the refresh itself, the write-back of a rotated token) and
 * this side asks it for a current access token each time a mailbox session
 * or an SMTP submission signs in.
 *
 * The errors are typed so the IMAP retry policy can tell a connection the
 * operator has to redo (parks the account, one chat notice) from a token
 * endpoint that is merely unreachable (retries on the ladder), without any
 * provider text riding along into logs or the operator's chat.
 */

export type EmailOAuthTokenErrorCode =
  | "OAUTH_RECONNECT_REQUIRED"
  | "OAUTH_SEND_SCOPE_MISSING"
  | "OAUTH_TOKEN_UNAVAILABLE";

export class EmailOAuthTokenError extends Error {
  readonly code: EmailOAuthTokenErrorCode;

  constructor(code: EmailOAuthTokenErrorCode, address: string) {
    super(
      code === "OAUTH_SEND_SCOPE_MISSING"
        ? `The mailbox connection for ${address} lacks permission to send; reconnect it with sending allowed.`
        : code === "OAUTH_RECONNECT_REQUIRED"
          ? `The mailbox connection for ${address} needs to be reconnected before Player One can sign in.`
          : `A sign-in token for ${address} could not be obtained from the mailbox connection.`,
    );
    this.name = "EmailOAuthTokenError";
    this.code = code;
  }
}

/** The gateway's own wording when a refresh is refused for good. */
const RECONNECT_MARKER = /needs to be reconnected/i;
/** The gateway's own wording when a send-purpose request lacks a send-capable scope. */
const SEND_SCOPE_MARKER = /lacks permission to send/i;

/**
 * The provider for an oauth2 account, over the gateway connection runtime the
 * host captured at registration. Not cached here: the gateway keeps the token
 * in memory until it nears expiry, so a call is cheap, and every sign-in gets
 * whatever is current.
 */
export function createConnectionAccessTokenProvider(
  account: ResolvedEmailAccount,
  connections: () => Pick<PluginRuntime["connections"], "mailboxAccessToken">,
): EmailAccessTokenProvider {
  const auth = account.auth;
  if (auth?.mode !== "oauth2") {
    throw new Error(`email account ${account.accountId} does not sign in with OAuth`);
  }
  return async ({ renew, purpose }) => {
    let token: { accessToken: string; expiresAt: number; scopes?: string[] };
    try {
      token = await connections().mailboxAccessToken({
        connectionRef: auth.connectionRef,
        ...(renew ? { forceRefresh: true } : {}),
        ...(purpose ? { purpose } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const errCode = (err as { code?: unknown })?.code;
      const code: EmailOAuthTokenErrorCode =
        purpose === "send" && (errCode === "missing_capability" || SEND_SCOPE_MARKER.test(message))
          ? "OAUTH_SEND_SCOPE_MISSING"
          : errCode === "needs_reconnect" || errCode === "not_connected" || RECONNECT_MARKER.test(message)
            ? "OAUTH_RECONNECT_REQUIRED"
            : "OAUTH_TOKEN_UNAVAILABLE";
      throw new EmailOAuthTokenError(code, account.address);
    }
    if (!token?.accessToken) {
      throw new EmailOAuthTokenError("OAUTH_TOKEN_UNAVAILABLE", account.address);
    }
    return {
      accessToken: token.accessToken, // secret-scan-ok: short-lived token handed to the sign-in
      expiresAt: token.expiresAt,
      ...(token.scopes ? { scopes: token.scopes } : {}),
    };
  };
}
