// Fixed identity for the first-run onboarding chat.
//
// The onboarding conversation runs in ONE known session (not a fresh random
// UUID per load) so a reload or restart mid-onboarding resumes the same chat
// instead of starting over, and so the hand-off into the full app lands on a
// deterministic URL.
//
// The runtime starts the first turn with a durable `onboarding-kickoff` system
// entry. It can safely recover a terminal first-run failure without depending
// on browser-local auto-send state.

export const ONBOARDING_SESSION_KEY = "agent:main:aa:onboarding";

/** Root-relative chat URL for the onboarding session (sessionKey, ':' -> '/'). */
export const ONBOARDING_SESSION_PATH = `/chat/${ONBOARDING_SESSION_KEY.split(":").join("/")}`;

/** Fallback interval between automatic `onboarding.kickoff` checks while waiting for a route. */
export const KICKOFF_ROUTE_WAIT_POLL_MS = 2_000;

/** Maximum automatic `waiting_for_route` checks before stopping polling (15 × 2 s = 30 s). */
export const KICKOFF_ROUTE_WAIT_MAX_ATTEMPTS = 15;

/** Plain non-error status line shown while waiting for the first AI account/route to finish setting up. */
export const KICKOFF_WAITING_MESSAGE = "Still setting up your AI account…";
