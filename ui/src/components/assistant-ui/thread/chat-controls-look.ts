/**
 * How the chat's own controls look, for the two hosts that draw them: a chat's (`ChatHeaderControls`) and the new chat
 * page's gear (`NewChatControls`), so the gear wears one look wherever it stands (dev-skills/ui-surfaces, B34).
 */

/**
 * The top-left bar: the floating row's one surface (.shell-float in index.css, B34: h-8, rounded-full, opaque bg-card
 * on the raised tier with the inset square backing); 4px in at the sides, 4px between the buttons, as the mock's
 * .chat-controls.
 */
export const CHAT_CONTROLS_PILL = "shell-float pointer-events-auto flex items-center gap-1 px-1";

/** The strip beside the input: the same surface as a column one 32px button wide, its buttons touching. */
export const CHAT_CONTROLS_STRIP = "shell-float pointer-events-auto flex h-auto w-8 flex-col";

/**
 * The top-left bar's buttons, the mock's .chat-controls: 26px circles in the
 * muted tone, the hover tone under the pointer and while their panel is open.
 */
export const FLOATING_TRIGGER =
  "relative h-[26px] w-[26px] rounded-full text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground";

/**
 * The floating triggers' touch reach: 9px above and below the 26px circle
 * (44px tall), and only half the 4px gap to each side, so neighbours never
 * take each other's presses.
 */
export const FLOATING_REACH = "-bottom-[9px] -left-0.5 -right-0.5 -top-[9px]";

/**
 * The strip's buttons beside the input (Share and the gear): the shell's 32px
 * round icon button in the same muted tone.
 */
export const STRIP_TRIGGER =
  "relative h-8 w-8 rounded-full text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground";

/**
 * Their touch reach: 6px out to each side (44px wide), none up or down, since
 * they touch: a neighbour never takes another's press.
 */
export const STRIP_REACH = "-left-1.5 -right-1.5 top-0 bottom-0";
