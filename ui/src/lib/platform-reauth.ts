import { buildPlatformSignInStartUrl, challengeFor, generateVerifier, PLATFORM_SIGN_IN_ROUTE } from "@/lib/platform-sign-in";

/**
 * The browser's half of the backup re-check by a fresh platform sign-in (#88;
 * the runtime's half is runtime/src/gateway/platform-reauth.ts).
 *
 * On an installation that signs people in through Player One nobody has a
 * password here, so a backup with secrets, a move code or a restore asks for a
 * fresh sign-in instead. The Backups page cannot leave for the auth server the
 * way the login page does, because the dialog that asked holds the person's
 * choices (a selection, a passphrase, a pasted move code). So the sign-in runs
 * in a window of its own. The page mints a PKCE verifier and keeps it in
 * memory, sends that window to the gateway's start with `purpose=reauth` and
 * the verifier's challenge, and waits. The window comes back to
 * `/login?reauth=<code>&for=<challenge>`, where `relayPlatformReauth` (run
 * before the app mounts) hands the answer to the waiting page and closes.
 *
 * The answer travels over a BroadcastChannel, not `window.opener`, because the
 * auth server's pages may cut the opener (Cross-Origin-Opener-Policy) and the
 * answer must still arrive. The code is worth nothing without the verifier,
 * which never leaves the page that asked, and the gateway takes it once.
 */

/** The channel the sign-in window answers on: same origin only, by the browser's rule. */
export const PLATFORM_REAUTH_CHANNEL = "player-one:platform-reauth";

/** The start route's `purpose` value. Pinned to the runtime's by platform-tests/unit/platform-reauth-parity.test.ts. */
export const PLATFORM_REAUTH_PURPOSE = "reauth";

/** The query names the gateway sends the window back with. Pinned to the runtime's. */
export const PLATFORM_REAUTH_QUERY = { code: "reauth", error: "reauth_error", challenge: "for" } as const;

/** What the gateway can say went wrong, and nothing else: the query is another page's word. Pinned to the runtime's. */
export const PLATFORM_REAUTH_ERRORS = [
  "reauth_unsupported",
  "access_denied",
  "login_required",
  "exchange_failed",
  "sign_in_failed",
] as const;

export type PlatformReauthError = (typeof PLATFORM_REAUTH_ERRORS)[number];

export type PlatformReauthResult = { kind: "code"; code: string } | { kind: "error"; error: PlatformReauthError };

/** The answer as the window passes it on: the result, and the challenge of the attempt it answers. */
export interface PlatformReauthAnswer {
  challenge: string;
  result: PlatformReauthResult;
}

/** The gateway's one-time code and the S256 challenge: base64url, bounded, so a hostile query is passed on as a failure. */
const CODE_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * A result read from anyone's word, the query or a message: a well-formed code,
 * a known error, and anything else the generic failure, so nothing hostile is
 * ever passed on as a code or looked up as words.
 */
function readResult(code: unknown, error: unknown): PlatformReauthResult {
  if (typeof code === "string") {
    return CODE_PATTERN.test(code) ? { kind: "code", code } : { kind: "error", error: "sign_in_failed" };
  }
  const known = typeof error === "string" && (PLATFORM_REAUTH_ERRORS as readonly string[]).includes(error);
  return { kind: "error", error: known ? (error as PlatformReauthError) : "sign_in_failed" };
}

/** The window's own query on `/login`, when it is a re-check's answer; null for anything else. */
export function parsePlatformReauthReturn(search: string): PlatformReauthAnswer | null {
  const params = new URLSearchParams(search);
  const challenge = params.get(PLATFORM_REAUTH_QUERY.challenge);
  const code = params.get(PLATFORM_REAUTH_QUERY.code);
  const error = params.get(PLATFORM_REAUTH_QUERY.error);
  if (challenge === null || (code === null && error === null) || !CHALLENGE_PATTERN.test(challenge)) return null;
  return { challenge, result: readResult(code, error) };
}

function openChannel(): BroadcastChannel | null {
  try {
    return typeof BroadcastChannel === "function" ? new BroadcastChannel(PLATFORM_REAUTH_CHANNEL) : null;
  } catch {
    return null;
  }
}

/**
 * When this window is a re-check's answer, pass it on and close. Run before
 * the app mounts; true means the app must not, because this window has no
 * other job. A window the browser will not let a script close stays open,
 * and the caller tells the person they can close it.
 */
export function relayPlatformReauth(location: Pick<Location, "pathname" | "search"> = window.location): boolean {
  if (location.pathname !== PLATFORM_SIGN_IN_ROUTE) return false;
  const answer = parsePlatformReauthReturn(location.search);
  if (!answer) return false;
  // The code off the address bar and out of the history before anything else,
  // in case the browser keeps this window open.
  try {
    window.history.replaceState(null, "", PLATFORM_SIGN_IN_ROUTE);
  } catch {
    /* no history to rewrite */
  }
  const channel = openChannel();
  channel?.postMessage(answer);
  channel?.close();
  try {
    window.close();
  } catch {
    /* not closable by script: the page says so */
  }
  return true;
}

/** An attempt under way: the verifier stays here, the challenge names the answer to wait for. */
export interface PlatformReauthAttempt {
  verifier: string;
  challenge: string;
  /** The gateway's start URL for this attempt, to send the sign-in window to. */
  startUrl: string;
}

/** Mint an attempt. Null when the challenge cannot be made (no `crypto.subtle`, an insecure origin). */
export async function preparePlatformReauth(authBaseUrl: string): Promise<PlatformReauthAttempt | null> {
  try {
    const verifier = generateVerifier();
    const challenge = await challengeFor(verifier);
    const startUrl = buildPlatformSignInStartUrl(authBaseUrl, challenge, { purpose: PLATFORM_REAUTH_PURPOSE });
    return { verifier, challenge, startUrl };
  } catch {
    return null;
  }
}

/**
 * Wait for the answer to the attempt with `challenge`. Answers for another
 * attempt (another tab's, or an earlier one of this page's) are passed over.
 * Rejects with an AbortError when `signal` aborts, and at once when the browser
 * has no BroadcastChannel, because the answer could never arrive.
 */
export function awaitPlatformReauth(challenge: string, signal: AbortSignal): Promise<PlatformReauthResult> {
  return new Promise((resolve, reject) => {
    const channel = openChannel();
    if (!channel) {
      reject(new Error("This browser cannot receive the sign-in window's answer."));
      return;
    }
    const finish = () => {
      channel.close();
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      finish();
      reject(new DOMException("The sign-in was cancelled.", "AbortError"));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort);
    channel.onmessage = (event: MessageEvent<unknown>) => {
      const answer = event.data as { challenge?: unknown; result?: { kind?: unknown; code?: unknown; error?: unknown } } | null;
      if (!answer || typeof answer !== "object" || answer.challenge !== challenge) return;
      // Same origin is not the same as trustworthy: the answer is read as the query is.
      const result = answer.result && typeof answer.result === "object" ? answer.result : {};
      finish();
      resolve(readResult(result.kind === "code" ? result.code : undefined, result.error));
    };
  });
}
