/**
 * Leaf onboarding constants shared across prompt assembly, turn dispatch, and
 * kickoff delivery without pulling the session-input or plugin runtime graph
 * into light runtime modules.
 */
export const ONBOARDING_SESSION_KEY = "agent:main:aa:onboarding";
export const ONBOARDING_KICKOFF_TYPE = "onboarding-kickoff" as const;

/**
 * The main agent's first words to a new operator, right after the kickoff
 * card (operator ruling, 2026-10-16): it has no name yet, and naming it is the
 * first thing onboarding asks. The model sends it, not the runtime, so it can
 * render in the browser's language when that is not English.
 */
export const ONBOARDING_OPENING_LINE = "Hey, I've got no name right now. What would you like to call me?";
