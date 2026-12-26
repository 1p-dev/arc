/**
 * The answer to a command the operator's side sent in a chat on a coding harness, where the message after it would
 * otherwise go to a model of Arc's own: nothing is sent and no setting is changed, and the answer says what to send
 * instead (`get-reply.ts`). A skill Arc knows does not come here: its text goes to the harness.
 */

import { harnessDisplayName } from "../../canon/harnesses/index.js";

const SKILL_COMMAND = /^\/skill(?::|\s|$)/i;

export function harnessCommandAnswer(harness: string | undefined, command: string): string {
  const name = harness?.trim() ? harnessDisplayName(harness.trim()) : "the coding harness";
  if (SKILL_COMMAND.test(command.trim())) {
    return `Nothing was sent to ${name}: no skill of this agent has that name. Send /skill, the skill's name, then your request.`;
  }
  return `Your message was not sent to ${name}, and no setting was changed. In this chat a command goes on its own: send the command first, then your message.`;
}
