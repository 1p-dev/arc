// Fixed identity for the first-run onboarding chat.
//
// The onboarding conversation runs in ONE known session (not a fresh random
// UUID per load) so a reload or restart mid-onboarding resumes the same chat
// instead of starting over, and so the hand-off into the full app lands on a
// deterministic URL.
//
// The gateway starts the first turn with a durable `onboarding-kickoff` system
// entry. It can safely recover a terminal first-run failure without depending
// on browser-local auto-send state.

export const ONBOARDING_SESSION_KEY = "agent:main:aa:onboarding";

/** Root-relative chat URL for the onboarding session (sessionKey, ':' -> '/'). */
export const ONBOARDING_SESSION_PATH = `/chat/${ONBOARDING_SESSION_KEY.split(":").join("/")}`;
