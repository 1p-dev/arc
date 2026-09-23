// First-meeting (welcome) chat for a freshly forged agent.
//
// When a forged agent ships a welcome-pek.md (first-meeting instructions),
// applyPackToAgent installs it into the agent's workspace and the create flow
// surfaces a link to /chat/agent/<id>/aa/welcome. Landing on that fixed session
// path auto-sends a hidden kickoff (see hiddenKickoff.ts) so the AGENT opens its
// own first meeting: it reads welcome-pek.md (what it knows about the operator
// is the operator card's notes, already in its prompt; there is no USER.md any
// more) and asks only what's still missing, while staying usable in the meantime. The session key is FIXED (not a
// random UUID) so a reload mid-meeting resumes the same chat instead of
// re-triggering.
//
// This generalises the onboarding pattern (onboardingSession.ts, which is pinned
// to main's single bootstrap session) to ANY agent: the trigger is purely the
// `:aa:welcome` session-key suffix, so Index can recognise a first-meeting deep
// link with no router state -- it works as a plain relayed/shareable link.

import { hiddenKickoffAutoSend } from "./hiddenKickoff";

/** Structural tail of a first-meeting session key (`agent:<id>:aa:welcome`). */
export const WELCOME_SESSION_TAIL = "aa:welcome";

/** True if `sessionKey` is an agent's first-meeting (welcome) session. */
export function isWelcomeSessionKey(sessionKey: string | null | undefined): boolean {
  return !!sessionKey && sessionKey.endsWith(`:${WELCOME_SESSION_TAIL}`);
}

/** Fixed session key for `agentId`'s first meeting. */
export function welcomeSessionKey(agentId: string): string {
  return `agent:${agentId}:${WELCOME_SESSION_TAIL}`;
}

/** Root-relative chat URL for `agentId`'s first meeting (sessionKey, ':' -> '/'). */
export function welcomeSessionPath(agentId: string): string {
  return `/chat/${welcomeSessionKey(agentId).split(":").join("/")}`;
}

/**
 * Hidden kickoff that makes the agent open its first meeting. Fires once on the
 * empty welcome session (onlyWhenEmpty) and never shows as a user bubble; the
 * agent's reply is the first thing the operator sees.
 */
export const WELCOME_KICKOFF = hiddenKickoffAutoSend(
  "The operator just opened your first meeting. Read your welcome-pek.md and the notes about " +
    "the operator in your prompt, then begin: greet them warmly and ask only what's still missing, one topic at a time. " +
    "You can already help in the meantime.",
);
