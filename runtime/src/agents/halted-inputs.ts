/**
 * The messages that were waiting for a session when its position changed
 * hands: what the operator or a teammate wrote to it that it had not read
 * (the durable queue, `session-input/store.ts`).
 *
 * A halt drops what was queued before it, because a message from before the
 * stop would arrive after the stop notice and read as fresh work for the same
 * session. A session that takes the position over is not that session, and
 * what was written to the position is still owed to it, so each message a halt
 * drops is kept on the halted row (`SessionEntry.haltedInputs`), as its wakes
 * are, until the take-over passes it on (`team-chat/position-takeover.ts`) or
 * the halt is lifted.
 *
 * Only a person's own words and a teammate's message can be passed on. The
 * other sources (a channel contact, a connected instance, the runtime's own
 * entries) are written through doors that only their own session answers to.
 */
import type { InputProvenance } from "../sessions/input-provenance.js";
import type { SessionUserInput, StoredSessionInputPayload } from "./session-input/types.js";

/** How many messages a halted row keeps whole; past it a message is named by its sender and first words only. */
export const MAX_HALTED_INPUTS = 20;
/** The longest text kept whole; a longer one is named by its first words only. */
export const MAX_HALTED_INPUT_CHARS = 8_000;
/** All the text a halted row keeps, as a text pin may hold: past it the rest are named only. */
export const MAX_HALTED_TOTAL_CHARS = 64_000;
/** How many a halted row names at all, whole or not. */
const MAX_HALTED_NAMED = 100;
const PREVIEW_CHARS = 200;

/** What is passed on of a message: its words, who sent it, and the team chat it belonged to. */
export type CarriedInput = Pick<SessionUserInput, "text" | "inputProvenance" | "teamChat">;

export type HaltedInput = {
  /** The queue's own key for it, which names the copy that is passed on. */
  idempotencyKey: string;
  /** When it was queued. */
  queuedAt: number;
  /** Who wrote it: a session's key, "operator" for a person's own words, or the kind of any other source. */
  from: string;
  /** Its first words, for naming one that could not be passed on. */
  preview: string;
  /** What is passed on; absent when this one cannot move to another session. */
  input?: CarriedInput;
  /**
   * Written after the halt by a session that cannot resume it (A-1125-49): held without waking the session, and
   * delivered to it when its lead or the operator resumes it (`resumedInputsOf`), where one the halt dropped is not.
   */
  afterHalt?: true;
};

/** A message that did not reach the session that took the position over: who wrote it and its first words. */
export type InputNotDelivered = { from: string; preview: string };

function senderOf(provenance: InputProvenance | undefined): string {
  if (!provenance) {
    return "operator";
  }
  if (provenance.kind === "inter_session") {
    return provenance.sourceSessionKey ?? "a teammate";
  }
  return provenance.sourceChannel ? `${provenance.kind} (${provenance.sourceChannel})` : provenance.kind;
}

/**
 * A queued row as a halted row keeps it, or undefined when it is not a message
 * a person or a teammate wrote: a timer's callback, a command's exit, or one
 * of the runtime's own continuations (`internal_system`).
 */
export function haltedInputOf(row: {
  idempotencyKey: string;
  createdAt: number;
  payload: StoredSessionInputPayload;
}): HaltedInput | undefined {
  const input = row.payload.input;
  if (input?.kind !== "user") {
    return undefined;
  }
  const provenance = input.inputProvenance;
  if (provenance?.kind === "internal_system") {
    return undefined;
  }
  // A teammate's own message only: the other inter-session sources (a job's task, a worker's announcement) belong to the session they were for.
  const passesOn =
    (!provenance || (provenance.kind === "inter_session" && provenance.sourceTool === "teammate")) &&
    !input.attachments?.length &&
    input.text.length <= MAX_HALTED_INPUT_CHARS;
  const text = input.text.replace(/\s+/g, " ").trim();
  return {
    idempotencyKey: row.idempotencyKey,
    queuedAt: row.createdAt,
    from: senderOf(provenance),
    preview: text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS - 3)}...` : text,
    ...(passesOn
      ? {
          input: {
            text: input.text,
            ...(provenance ? { inputProvenance: provenance } : {}),
            ...(input.teamChat ? { teamChat: input.teamChat } : {}),
          },
        }
      : {}),
  };
}

/** What a dropped or taken row of the durable queue holds, as the store hands it on. */
export type QueuedRowTaken = { idempotencyKey: string; createdAt: number; payloadJson: string };

/** The messages among the rows a drop or a take removed; a row that cannot be read is not one. */
export function haltedInputsOf(rows: readonly QueuedRowTaken[]): HaltedInput[] {
  return rows.flatMap((row) => {
    try {
      const payload = JSON.parse(row.payloadJson) as StoredSessionInputPayload;
      return haltedInputOf({ idempotencyKey: row.idempotencyKey, createdAt: row.createdAt, payload }) ?? [];
    } catch {
      return [];
    }
  });
}

/**
 * What a halted row keeps of the messages it held and those a halt adds, oldest
 * first: the first `MAX_HALTED_INPUTS` whole within a text budget, and the rest
 * named by sender and first words only, so the row stays small and nothing is
 * dropped without a trace.
 */
export function keptHaltedInputs(held: readonly HaltedInput[], added: readonly HaltedInput[]): HaltedInput[] {
  let whole = 0;
  let chars = 0;
  return [...held, ...added].slice(0, MAX_HALTED_NAMED).map((item) => {
    if (!item.input) {
      return item;
    }
    const size = item.input.text.length;
    if (whole >= MAX_HALTED_INPUTS || chars + size > MAX_HALTED_TOTAL_CHARS) {
      const { input: _named, ...namedOnly } = item;
      return namedOnly;
    }
    whole += 1;
    chars += size;
    return item;
  });
}

/**
 * Would a halted row keep a message of `chars` characters whole, beside what it holds (`keptHaltedInputs`)? A send
 * to a stopped session says so: kept for its lead or the operator to see when they resume it, or not, at the cap
 * (the Arc lead, 25 Nov 2026: "cap the held after-halt messages per session ... and tell the sender when one is
 * dropped at the cap").
 */
export function keepsWhole(held: readonly HaltedInput[], chars: number): boolean {
  if (chars > MAX_HALTED_INPUT_CHARS) {
    return false;
  }
  let whole = 0;
  let total = 0;
  for (const item of held.slice(0, MAX_HALTED_NAMED)) {
    if (item.input) {
      whole += 1;
      total += item.input.text.length;
    }
  }
  return held.length < MAX_HALTED_NAMED && whole < MAX_HALTED_INPUTS && total + chars <= MAX_HALTED_TOTAL_CHARS;
}

/** The messages a lifted halt delivers to the session it resumes: those held after the halt, kept whole. */
export function resumedInputsOf(
  held: readonly HaltedInput[] | undefined,
): Array<HaltedInput & { input: CarriedInput }> {
  return (held ?? []).filter((item): item is HaltedInput & { input: CarriedInput } =>
    Boolean(item.afterHalt && item.input),
  );
}
