/** Whether a chat's turn stands marked as stuck; "starting" when it has not made its first request yet. */
export type ReplyStuck = boolean | "starting";

/** The notice as `chat.activity` carries it (`SessionActivityStuck` in the runtime's `session-activity.ts`). */
export function readReplyStuck(stuck: unknown): ReplyStuck {
  if (!stuck || typeof stuck !== "object") return false;
  return (stuck as { starting?: unknown }).starting === true ? "starting" : true;
}
