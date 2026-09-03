import type { Block, KnownBlock } from "@slack/web-api";
import { reduceInteractiveReply } from "easy/plugin-sdk/interactive-runtime";
import type { InteractiveReply } from "easy/plugin-sdk/interactive-runtime";
import { truncateSlackText } from "./truncate.js";

/**
 * The interactive ids Slack keeps for us.
 *
 * An `action_id` and a `block_id` are written into a posted message and sit in
 * the channel for as long as the message does; the click that returns them can
 * arrive long after the build that wrote them is gone. So these are dual-named:
 * new messages carry the Easy spelling, and a click on any message ever posted
 * is still recognised, through `isSlackReplyActionId` rather than an equality
 * test at the call site.
 */
export const SLACK_REPLY_BUTTON_ACTION_ID = "easy:reply_button";
export const SLACK_REPLY_SELECT_ACTION_ID = "easy:reply_select";
export const LEGACY_SLACK_REPLY_BUTTON_ACTION_ID = "openclaw:reply_button";
export const LEGACY_SLACK_REPLY_SELECT_ACTION_ID = "openclaw:reply_select";

const SLACK_REPLY_ACTION_IDS = new Set<string>([
  SLACK_REPLY_BUTTON_ACTION_ID,
  SLACK_REPLY_SELECT_ACTION_ID,
  LEGACY_SLACK_REPLY_BUTTON_ACTION_ID,
  LEGACY_SLACK_REPLY_SELECT_ACTION_ID,
]);

/** Did this click come from one of our reply blocks, under either spelling? */
export function isSlackReplyActionId(actionId: string): boolean {
  return SLACK_REPLY_ACTION_IDS.has(actionId);
}

/**
 * Block-id prefixes for the rows we render. Unlike the action ids these have no
 * reader to widen: the confirmation rewrite matches an inbound `block_id`
 * against the blocks of the SAME inbound message, so both sides always come off
 * one payload and a message posted under the old prefix keeps working with no
 * compatibility code at all.
 */
export const SLACK_REPLY_BUTTONS_BLOCK_ID_PREFIX = "easy_reply_buttons_";
export const SLACK_REPLY_SELECT_BLOCK_ID_PREFIX = "easy_reply_select_";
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
          action_id: SLACK_REPLY_BUTTON_ACTION_ID,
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
            text: truncateSlackText(
              block.placeholder?.trim() || "Choose an option",
              SLACK_PLAIN_TEXT_MAX,
            ),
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
