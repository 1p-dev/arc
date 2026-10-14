import type { Block, KnownBlock } from "@slack/web-api";
import { normalizeLegacySlackActionId, reduceInteractiveReply } from "player-one/plugin-sdk/interactive-runtime";
import type { InteractiveReply } from "player-one/plugin-sdk/interactive-runtime";
import { truncateSlackText } from "./truncate.js";

/**
 * The interactive ids Slack keeps for us.
 *
 * An `action_id` and a `block_id` are written into a posted message and sit in
 * the channel for as long as the message does. A click is recognised through
 * `isSlackReplyActionId` rather than an equality test at the call site.
 */
export const SLACK_REPLY_BUTTON_ACTION_ID = "player-one:reply_button";
export const SLACK_REPLY_SELECT_ACTION_ID = "player-one:reply_select";

const SLACK_REPLY_ACTION_IDS = new Set<string>([SLACK_REPLY_BUTTON_ACTION_ID, SLACK_REPLY_SELECT_ACTION_ID]);

/**
 * Slack refuses a block whose elements share an `action_id` (`invalid_blocks`,
 * "action_id already exists"), so each reply button carries its own: the reply
 * id and the button's place in its row, `player-one:reply_button:1`.
 */
export function slackReplyButtonActionId(index: number): string {
  return `${SLACK_REPLY_BUTTON_ACTION_ID}:${index}`;
}

/**
 * Did this click come from one of our reply blocks, with or without a button's
 * place? A message posted before the rename carries the old prefix.
 */
export function isSlackReplyActionId(rawActionId: string): boolean {
  const actionId = normalizeLegacySlackActionId(rawActionId);
  if (SLACK_REPLY_ACTION_IDS.has(actionId)) {
    return true;
  }
  const separator = actionId.lastIndexOf(":");
  return (
    separator > 0 &&
    /^\d+$/.test(actionId.slice(separator + 1)) &&
    SLACK_REPLY_ACTION_IDS.has(actionId.slice(0, separator))
  );
}

/**
 * Block-id prefixes for the rows we render. The confirmation rewrite matches an
 * inbound `block_id` against the blocks of the SAME inbound message, so both
 * sides always come off one payload.
 */
export const SLACK_REPLY_BUTTONS_BLOCK_ID_PREFIX = "player_one_reply_buttons_";
export const SLACK_REPLY_SELECT_BLOCK_ID_PREFIX = "player_one_reply_select_";
const SLACK_SECTION_TEXT_MAX = 3000;
const SLACK_PLAIN_TEXT_MAX = 75;

export type SlackBlock = Block | KnownBlock;

export function buildSlackInteractiveBlocks(interactive?: InteractiveReply): SlackBlock[] {
  const initialState = {
    blocks: [] as SlackBlock[],
    buttonIndex: 0,
    selectIndex: 0,
  };
  return reduceInteractiveReply(interactive, initialState, (state, block) => {
    if (block.type === "text") {
      const trimmed = block.text.trim();
      if (!trimmed) {
        return state;
      }
      state.blocks.push({
        type: "section",
        text: {
          type: "mrkdwn",
          text: truncateSlackText(trimmed, SLACK_SECTION_TEXT_MAX),
        },
      });
      return state;
    }
    if (block.type === "buttons") {
      if (block.buttons.length === 0) {
        return state;
      }
      state.blocks.push({
        type: "actions",
        block_id: `${SLACK_REPLY_BUTTONS_BLOCK_ID_PREFIX}${++state.buttonIndex}`,
        elements: block.buttons.map((button, choiceIndex) => ({
          type: "button",
          action_id: slackReplyButtonActionId(choiceIndex),
          text: {
            type: "plain_text",
            text: truncateSlackText(button.label, SLACK_PLAIN_TEXT_MAX),
            emoji: true,
          },
          value: button.value,
        })),
      });
      return state;
    }
    if (block.options.length === 0) {
      return state;
    }
    state.blocks.push({
      type: "actions",
      block_id: `${SLACK_REPLY_SELECT_BLOCK_ID_PREFIX}${++state.selectIndex}`,
      elements: [
        {
          type: "static_select",
          action_id: SLACK_REPLY_SELECT_ACTION_ID,
          placeholder: {
            type: "plain_text",
            text: truncateSlackText(block.placeholder?.trim() || "Choose an option", SLACK_PLAIN_TEXT_MAX),
            emoji: true,
          },
          options: block.options.map((option, choiceIndex) => ({
            text: {
              type: "plain_text",
              text: truncateSlackText(option.label, SLACK_PLAIN_TEXT_MAX),
              emoji: true,
            },
            value: option.value,
          })),
        },
      ],
    });
    return state;
  }).blocks;
}
