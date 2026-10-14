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

export type EmailOAuthTokenErrorCode = "OAUTH_RECONNECT_REQUIRED" | "OAUTH_TOKEN_UNAVAILABLE";

export class EmailOAuthTokenError extends Error {
  readonly code: EmailOAuthTokenErrorCode;

  constructor(code: EmailOAuthTokenErrorCode, address: string) {
    super(
      code === "OAUTH_RECONNECT_REQUIRED"
        ? `The mailbox connection for ${address} needs to be reconnected before Player One can sign in.`
        : `A sign-in token for ${address} could not be obtained from the mailbox connection.`,
    );
    this.name = "EmailOAuthTokenError";
    this.code = code;
  }
}

/** The gateway's own wording when a refresh is refused for good. */
const RECONNECT_MARKER = /needs to be reconnected/i;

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
  return async ({ renew }) => {
    let token: { accessToken: string; expiresAt: number };
    try {
      token = await connections().mailboxAccessToken({
        connectionRef: auth.connectionRef,
        ...(renew ? { forceRefresh: true } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new EmailOAuthTokenError(
        RECONNECT_MARKER.test(message) ? "OAUTH_RECONNECT_REQUIRED" : "OAUTH_TOKEN_UNAVAILABLE",
        account.address,
      );
    }
    if (!token?.accessToken) {
      throw new EmailOAuthTokenError("OAUTH_TOKEN_UNAVAILABLE", account.address);
    }
    return { accessToken: token.accessToken, expiresAt: token.expiresAt }; // secret-scan-ok: short-lived token handed to the sign-in
  };
}
