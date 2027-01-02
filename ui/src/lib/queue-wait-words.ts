/** An Inbox entry's reply that is queued behind the agent's other work. */
export const WAITING_ITS_TURN = "Waiting its turn";

/**
 * When a message in a chat's queue goes in: the row's label, and the longer line for its tooltip and screen readers. What
 * the operator writes joins the running reply as soon as it can, so no line tells them to wait for another turn.
 */
export const JOINS_AT_NEXT_STEP = {
  label: "Joins at the next step",
  note: "Kept safely. It joins this reply at its next step, or goes as soon as the reply ends.",
} as const;

export const JOINS_AFTER_COMPACTION = {
  label: "Joins when the chat has been compacted",
  note: "Kept safely. It joins by itself as soon as the chat has been compacted.",
} as const;

/** It can't join this reply: it needs a turn of its own, the reply may not take it, or it waits behind such a message. */
export const GOES_AFTER_REPLY = {
  label: "Goes after this reply",
  note: "Kept safely. It can't join this reply, so it goes as soon as the reply ends.",
} as const;

/** Another chat is using a command-line model that serves one chat at a time. */
export const WAITING_FOR_OTHER_CHAT = {
  label: "Waiting for another chat",
  note: "Kept safely. This model answers one chat at a time and another chat is using it. It goes as soon as the model is free.",
} as const;
