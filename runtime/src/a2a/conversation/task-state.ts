/**
 * The public A2A task-state vocabulary, owned once for this instance.
 *
 * It is written here rather than imported from `@a2a-js/sdk` because no SDK type
 * may cross into the store, the UI or the tools: the adapter is the only module
 * that sees the SDK, and everything behind it compares against these literals.
 * Chunk B's transport maps the SDK's states onto these and nothing else.
 *
 * NOT in `canon/`. The canon owns shared facts in the models / providers /
 * accounts / auth domain; a task's lifecycle is none of those, and its only
 * readers are the A2A store, the transport and the projection. `a2a-grant-state`
 * IS in the canon because a grant is an authorization fact.
 *
 * `unknown` is a member on purpose. A peer may name a state this build has never
 * heard of, and the honest record of that is a row that says so, not a coerced
 * `working` that a reader would act on.
 *
 * AND IT DENIES WHERE IT COUNTS. Keeping an unreadable state is a record, not a
 * permission: every DECISION taken on this vocabulary has to fall the safe way
 * for `unknown`, which here means `isTerminalA2aTaskState` answering false. A
 * task this build cannot classify is one nobody may declare finished, so a
 * reconnect keeps reconciling it instead of abandoning live work.
 */

export const A2A_PUBLIC_TASK_STATES = [
  "submitted",
  "working",
  "input-required",
  "auth-required",
  "completed",
  "canceled",
  "failed",
  "rejected",
  "unknown",
] as const;

export type A2aPublicTaskState = (typeof A2A_PUBLIC_TASK_STATES)[number];

/**
 * A peer's state string as one of ours.
 *
 * Anything unrecognised becomes `unknown` rather than throwing: a task we cannot
 * classify is still a task we have to keep a truthful row for, and refusing the
 * whole update would lose the ordering high-water mark with it.
 */
export function normalizeA2aPublicTaskState(value: unknown): A2aPublicTaskState {
  return typeof value === "string" && (A2A_PUBLIC_TASK_STATES as readonly string[]).includes(value)
    ? (value as A2aPublicTaskState)
    : "unknown";
}

/**
 * True when no further work will arrive for this task.
 *
 * `input-required` and `auth-required` are NOT terminal: the task is waiting on
 * somebody, which is the case a conversation exists to carry. `unknown` is not
 * terminal either, because treating an unreadable state as finished is how a
 * live task is quietly abandoned.
 */
export function isTerminalA2aTaskState(state: A2aPublicTaskState): boolean {
  return TERMINAL_A2A_TASK_STATES.includes(state as (typeof TERMINAL_A2A_TASK_STATES)[number]);
}

/**
 * The same fact as `isTerminalA2aTaskState`, as values a SQL statement can hold.
 *
 * The store has to ask this question inside an upsert, where it cannot call a
 * function, and restating the list in SQL is how the two would drift. Exported
 * so the statement is built from this one list.
 */
export const TERMINAL_A2A_TASK_STATES = ["completed", "canceled", "failed", "rejected"] as const;
