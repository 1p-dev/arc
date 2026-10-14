import { GatewayRequestError, REQUEST_TIMEOUT_MS } from "@/gateway/requestError";

/**
 * What the operator is told when a subscription sign-in (or the refresh that
 * falls back to one) got NO answer from the runtime: the call timed out, the
 * connection dropped mid-call, or there was no connection to send it on.
 *
 * An answer the runtime did send carries its own words and is shown as they
 * are; these are only for its silence. The distinction matters most for the
 * finishing call: once the pasted code has gone, the runtime may have
 * connected the account even though no answer came back, so the words must
 * not claim it failed. A success announces itself to every open page, so the
 * card is where the operator looks next.
 */
export type SignInStage = "start" | "finish" | "refresh";

export function signInNoAnswerMessage(stage: SignInStage, error: unknown): string {
  const reason = error instanceof GatewayRequestError ? error.reason : undefined;
  const seconds = Math.round(REQUEST_TIMEOUT_MS / 1000);
  const silence =
    reason === "not_connected"
      ? "Player One is not connected"
      : reason === "timeout"
        ? `Player One did not answer within ${seconds} seconds`
        : reason === "connection_lost"
          ? "The connection to Player One dropped before it answered"
          : `Player One did not answer (${error instanceof Error ? error.message : String(error)})`;
  switch (stage) {
    case "start":
      return `${silence}, so the sign-in could not start. Wait until Player One is connected, then try again.`;
    case "refresh":
      return `${silence}, so the refresh did not finish. Wait until Player One is connected, then try again.`;
    default:
      return reason === "not_connected"
        ? `${silence}, so the code was not sent. Wait until Player One is connected, then start the sign-in again.`
        : `${silence}, so this sign-in may or may not have finished. Check this account's card: if it still needs signing in, start the sign-in again.`;
  }
}

/**
 * Whether a sign-in's answer is the runtime confirming it: a success names the
 * row it wrote and where it landed. Anything less is not a success, whatever
 * `ok` says, and the sign-in window must not close as if it were.
 */
export function isConfirmedSignIn(payload: unknown): boolean {
  const answer = payload as { profileId?: unknown; outcome?: unknown } | null | undefined;
  return (
    typeof answer?.profileId === "string" &&
    answer.profileId.length > 0 &&
    typeof answer.outcome === "string" &&
    answer.outcome.length > 0
  );
}
