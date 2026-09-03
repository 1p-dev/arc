/**
 * The "All projects" red: the tone the project selector's trigger wears when
 * the scope is every project, a solid red with white text (the ui-design
 * doctrine's colour for a state the operator chose). One owner, so the
 * live-call hint at the transcript's tail reads as the same red family in
 * both themes without restating the tokens.
 */
export const ALL_PROJECTS_TONE_CLASS = "bg-red-700 text-white shadow-sm ring-1 ring-destructive/30";

/** The tone as a pressable control: the project selector's trigger and the Hang up button. */
export const ALL_PROJECTS_TRIGGER_CLASS = `${ALL_PROJECTS_TONE_CLASS} hover:bg-red-800 hover:opacity-100`;
