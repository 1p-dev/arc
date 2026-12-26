/**
 * Anthropic's refusal of another app on a Claude sign-in: a 400 saying third-party apps draw from the account's extra
 * usage. It is recorded as a fixed code, and a turn it ended says the sentence below, never Anthropic's words.
 */

import { accountKindForCredential } from "../agents/account-plan-predicate.js";
import { resolvePlayerOneCodingAgentDir } from "../agents/agent-paths.js";
import { ensureAuthProfileStore } from "../agents/auth-profiles.js";
import { extractFailureBody } from "./protocol-proxy-failure.js";

export const CLAUDE_SIGN_IN_REFUSED = "claude_sign_in_extra_usage";
export const CLAUDE_SIGN_IN_REFUSED_MESSAGE =
  "Anthropic refused this: on a Claude sign-in, other apps draw from extra usage. Pick Claude Code or Arc, turn on extra usage, or add an Anthropic API key.";

const REFUSAL_WORDS = "third-party apps now draw from your extra usage";

/** Whether a failed call is that refusal, on an account that is a Claude sign-in. Never throws. */
export function isClaudeSignInRefusal(failure: {
  provider: string;
  status?: number;
  profileId?: string;
  body?: string;
  error?: unknown;
}): boolean {
  const { provider, status, profileId } = failure;
  const words = failure.body ?? extractFailureBody(failure.error);
  if (provider !== "anthropic" || status !== 400 || !profileId || !words.toLowerCase().includes(REFUSAL_WORDS)) {
    return false;
  }
  try {
    const store = ensureAuthProfileStore(resolvePlayerOneCodingAgentDir(), { allowKeychainPrompt: false });
    return accountKindForCredential(provider, store.profiles[profileId]) === "subscription";
  } catch {
    return false;
  }
}
