/**
 * The facts the "Sign in with GitHub" panel and the chat's sign-in card share
 * (`components/setup/GitHubDeviceSignIn.tsx`, `components/chat/ProviderSignInCard.tsx`).
 */

/** The provider whose card offers the sign-in (the runtime's `github-copilot`). */
export const GITHUB_SIGN_IN_PROVIDER = "github-copilot";

export type DeviceSignIn = { sessionId: string; userCode: string; url: string; expiresAt: number };

/** A device sign-in from `onboard.oauth.start`'s answer, or undefined when the answer is not one. */
export function readDeviceSignIn(payload: unknown): DeviceSignIn | undefined {
  const p = payload as
    | { flowType?: unknown; sessionId?: unknown; userCode?: unknown; authUrl?: unknown; expiresAt?: unknown }
    | undefined;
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

/** The account a finished sign-in wrote, the GitHub login it was for, and whether anything stayed off. */
export type DeviceSignInDone = {
  profileId: string;
  login?: string;
  providerStayedOff?: boolean;
  accountStayedOff?: boolean;
};

/** The one page GitHub sends a person to with a code; a link to any other is not drawn. */
export const GITHUB_DEVICE_PAGE = "https://github.com/login/device";
