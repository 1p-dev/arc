// Fixed identity for the first-run onboarding chat.
//
// The onboarding conversation runs in ONE known session (not a fresh random
// UUID per load) so a reload or restart mid-onboarding resumes the same chat
// instead of starting over, and so the hand-off into the full app lands on a
// deterministic URL.
//
// The agent's first turn is triggered by a hidden kickoff (see hiddenKickoff.ts,
// the reusable primitive): a synthetic `[[oc:hidden-kickoff]]` message that fires
// once on the empty session and never shows as a user bubble. The agent opens
// the conversation itself from BOOTSTRAP.md ("Hey, I'm Easy...").

import { hiddenKickoffAutoSend } from "./hiddenKickoff";

export const ONBOARDING_SESSION_KEY = "agent:main:aa:onboarding";

/** Root-relative chat URL for the onboarding session (sessionKey, ':' -> '/'). */
export const ONBOARDING_SESSION_PATH = `/chat/${ONBOARDING_SESSION_KEY.split(":").join("/")}`;

/** AutoSendMessageConfig that triggers the agent's first onboarding turn. */
export const ONBOARDING_KICKOFF = hiddenKickoffAutoSend(
  "The operator has just arrived. Begin onboarding now, following your instructions.",
);
