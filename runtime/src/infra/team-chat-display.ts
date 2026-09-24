/**
 * How messages between agents are drawn in the operator's chats: the one
 * vocabulary, for every path that reads or writes it. The operator card holds
 * the value (`contacts.teamChatDisplay`), the `team_chat_display` tool and the
 * contacts RPC write it, and the UI draws by it (`ui/src/lib/team-chat-display.ts`
 * is a copy across the wire, pinned by `platform-tests/unit/team-chat-display-parity.test.ts`).
 *
 * - `show`: every team-chat card, as they have always been drawn.
 * - `compact`: a run of consecutive team-chat cards folds into one line that
 *   names the agents and the count, and opens on a tap.
 * - `hide`: the cards are not drawn; a small marker stands where the run was.
 *
 * WHY IT EXISTS. An operator told their main agent many times to stop showing
 * the agents' messages to each other, and the agent could not: every teammate
 * message arrives with a route telling it to answer with `teammate send`, and
 * both the message and the answer are cards the platform draws. How they are
 * drawn is the operator's setting, not the agent's behaviour, so the agent is
 * given the setting instead of a rule it cannot keep.
 *
 * The default is `show` (operator, 2026-09-24): nothing changes for anyone until
 * an agent or the operator picks `compact` or `hide`. A card with no value, or
 * one this runtime no longer knows, reads as `show`.
 *
 * Pure: no I/O, so any module may import it.
 */

export const TEAM_CHAT_DISPLAY_MODES = ["show", "compact", "hide"] as const;

export type TeamChatDisplayMode = (typeof TEAM_CHAT_DISPLAY_MODES)[number];

export const DEFAULT_TEAM_CHAT_DISPLAY: TeamChatDisplayMode = "show";

export const INVALID_TEAM_CHAT_DISPLAY_CODE = "invalid_display_mode";

export function isTeamChatDisplayMode(value: unknown): value is TeamChatDisplayMode {
  return typeof value === "string" && (TEAM_CHAT_DISPLAY_MODES as readonly string[]).includes(value);
}

/** A stored value as the mode it means: anything unknown is the default. */
export function readTeamChatDisplayMode(value: unknown): TeamChatDisplayMode {
  return isTeamChatDisplayMode(value) ? value : DEFAULT_TEAM_CHAT_DISPLAY;
}

export type TeamChatDisplayCheck =
  | { ok: true; mode: TeamChatDisplayMode }
  | {
      ok: false;
      code: typeof INVALID_TEAM_CHAT_DISPLAY_CODE;
      message: string;
      expected: readonly TeamChatDisplayMode[];
    };

/**
 * Strict, like the card's other fields: one of the three words, in lower case.
 * The refusal names them, so a caller corrects itself and retries; nothing is
 * stored on one.
 */
export function checkTeamChatDisplayMode(value: unknown): TeamChatDisplayCheck {
  if (isTeamChatDisplayMode(value)) {
    return { ok: true, mode: value };
  }
  return {
    ok: false,
    code: INVALID_TEAM_CHAT_DISPLAY_CODE,
    message: `mode must be one of ${TEAM_CHAT_DISPLAY_MODES.join(", ")}.`,
    expected: TEAM_CHAT_DISPLAY_MODES,
  };
}
