/**
 * Leaf onboarding constants shared across prompt assembly, turn dispatch, and
 * kickoff delivery without pulling the session-input or plugin runtime graph
 * into light runtime modules.
 */
export const ONBOARDING_SESSION_KEY = "agent:main:aa:onboarding";
export const ONBOARDING_KICKOFF_TYPE = "onboarding-kickoff" as const;

/** The skill that carries the welcome on once setup is saved; `onboarding_complete` pins it to the chat. */
export const FIRST_RUN_GUIDE_SKILL = "first-run-guide";
