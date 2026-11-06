import { choiceRevealed, DECK_MARKS } from "../canon/a2ui-chat-catalogue.mjs";
import { answerData, reopenedNumbers, startOverData } from "./build.js";
import { composeUiResponseText } from "./compose.js";
import { offeredFiles, unsentFileList } from "./file-chips.js";
import { isUiId } from "./ids.js";
import {
  collectActionContexts,
  collectDeclaredActions,
  collectDeclaredFields,
  FORM_SKIPPED_KEY,
  formAllowsSkip,
  readDataPath,
} from "./spec-fields.js";
import type { UiResponseStamp } from "./stamp.js";
import { PENDING_PRESS_TTL_MS, type UiInstancesStore } from "./store.js";
import { type CardLimits, type CardRecord, DISMISS_ACTION, REOPEN_ACTION, type UiResponse } from "./types.js";

/**
 * The answer path (seam S5): one acceptance function the `agent` door and the
 * `chat.send` steer both call when a request carries `uiResponse`.
 *
 * The checks, in the order S5 lists them: the connection is the operator's;
 * the card is the request's session's; the action is one the card declared;
 * the values are typed, sized and among the declared options; the press is
 * bound to the card's round and revision; the card is open. Then the lock:
 * `open -> pending` in one statement, so of two presses exactly one wins.
 * The accepted press's text is composed here, by the server, and the caller
 * sends it with directive parsing off. A refused press changes nothing.
 *
 * Final actions take the lock and are answered once. Non-final actions are
 * repeatable and rate-limited, and do not lock. `dismiss` closes the card
 * without an answer. `reopen` is the operator's change of mind (DECISIONS 27):
 * on an answered card, bound to the round and revision that answer was made
 * on, it opens the card again at the next round and revision in one
 * statement, carries no values, and its turn tells the agent the earlier
 * answer is withdrawn; the next answer is a revision. A deck's Start over is
 * the one reopen with values: its marks cleared, written into the record in
 * the same statement (`startOverData`, DECISIONS 93). A dropped turn calls
 * `release()`, which gives the lock back so the answer is not lost with it
 * (for a reopen: the card is answered again, as it was).
 */

export type UiResponseRefusalReason =
  /** The runtime has not installed UI cards; the door refuses before any check. */
  | "unavailable"
  | "invalid_request"
  | "not_operator"
  | "unknown_card"
  | "wrong_session"
  | "unknown_action"
  | "invalid_values"
  | "stale_round"
  | "stale_revision"
  | "not_open"
  /**
   * A reopen on a card that has no answer to change: open, being answered, or closed; or a question whose answer has
   * been shown, which is settled once the person has seen it (DECISIONS 88).
   */
  | "not_answered"
  | "rate_limited"
  /** A vault field's capture could not be taken: its ticket or staged value (lane vault-field, `vault-promote.ts`). */
  | "vault_capture"
  /** The vault refused the capture on its own rules (a name another owner holds, a kind change). */
  | "vault_refused"
  /** The vault could not store the capture. */
  | "vault_unavailable";

export type UiResponseRefusal = {
  ok: false;
  reason: UiResponseRefusalReason;
  /** One sentence the UI can show. */
  message: string;
  details: {
    uiId?: string;
    state?: CardRecord["state"];
    round?: number;
    revision?: number;
    path?: string;
    retryAfterMs?: number;
    /** For a vault refusal: what went wrong, by name (`ticket_expired`, `name_owned`, ...). */
    vault?: string;
  };
};

export type UiResponseAcceptance = {
  ok: true;
  uiId: string;
  card: CardRecord;
  /** The user text to send in place of the typed message. */
  message: string;
  marker: string;
  /** What the user entry carries as `__playerOne.uiResponse`: the press, by card, round, revision and action. */
  stamp: UiResponseStamp;
  /** A final action took the lock; a non-final one did not. */
  final: boolean;
  dismissed: boolean;
  /** The operator's change of mind: the answered card is open again at the next round and revision. */
  reopened: boolean;
  /** The turn carrying this press was dropped: free the lock so the answer is not lost. */
  release: () => void;
};

export type AcceptUiResponseResult = UiResponseAcceptance | UiResponseRefusal;

export type AcceptUiResponseInput = {
  /** The raw `uiResponse` parameter, before any checking. */
  uiResponse: unknown;
  /** The canonical session key the request addressed. */
  sessionKey: string;
  /** Whether the connection is the operator's chat UI. Decided by the door, from server-side facts only. */
  operatorConnection: boolean;
  /** Where this session's transcript is, for the append watcher; null when unknown. */
  transcriptPath: string | null;
};

export type UiResponseAcceptor = (input: AcceptUiResponseInput) => AcceptUiResponseResult;

/** A pending press older than this with no row to show for it is treated as dropped (the store owns the number). */
export { PENDING_PRESS_TTL_MS };

export const DEFAULT_PRESS_RATE_LIMIT = { max: 30, windowMs: 60 * 1000 } as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function refuse(
  reason: UiResponseRefusalReason,
  message: string,
  details: UiResponseRefusal["details"] = {},
): UiResponseRefusal {
  return { ok: false, reason, message, details };
}

/** The `uiResponse` parameter as the composer sends it, or undefined when malformed. */
export function normalizeUiResponse(raw: unknown): UiResponse | undefined {
  if (!isPlainObject(raw)) {
    return undefined;
  }
  const { uiId, round, revision, action, values, context, idempotencyKey } = raw;
  if (!isUiId(uiId)) {
    return undefined;
  }
  if (!Number.isInteger(round) || (round as number) < 1 || !Number.isInteger(revision) || (revision as number) < 1) {
    return undefined;
  }
  if (typeof action !== "string" || !action.trim() || action.length > 80) {
    return undefined;
  }
  if (values !== undefined && !isPlainObject(values)) {
    return undefined;
  }
  if (context !== undefined && !isPlainObject(context)) {
    return undefined;
  }
  if (typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
    return undefined;
  }
  return {
    uiId,
    round: round as number,
    revision: revision as number,
    action: action.trim(),
    ...(values ? { values } : {}),
    ...(context ? { context } : {}),
    idempotencyKey: idempotencyKey.trim(),
  };
}

type ValueProblem = { path: string; message: string };

function jsonType(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value;
}

/** Keys that reach `Object.prototype` when a record is merged into the data model. */
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

function isPrimitive(value: unknown): boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function checkValues(
  card: CardRecord,
  values: Record<string, unknown>,
  limits: Pick<CardLimits, "maxDataBytes" | "maxTextChars" | "maxListItems">,
): ValueProblem | null {
  const bytes = Buffer.byteLength(JSON.stringify(values), "utf8");
  if (bytes > limits.maxDataBytes) {
    return { path: "/values", message: `values are ${bytes} bytes; the limit is ${limits.maxDataBytes}` };
  }
  const declared = collectDeclaredFields(card.spec, card.data);
  for (const [key, value] of Object.entries(values)) {
    const field = declared.get(key);
    if (!field) {
      // A FormFlow skip: the form's own action with `skipped: true`, only on a form that offers it.
      if (key === FORM_SKIPPED_KEY && value === true && formAllowsSkip(card.spec)) {
        continue;
      }
      return { path: `/values/${key}`, message: `"${key}" is not a field of this card` };
    }
    const seeded = readDataPath(card.data, `/${key}`);
    if (seeded !== undefined && seeded !== null && jsonType(seeded) !== jsonType(value)) {
      return { path: `/values/${key}`, message: `"${key}" must be a ${jsonType(seeded)}, not a ${jsonType(value)}` };
    }
    if (typeof value === "string") {
      if (value.length > limits.maxTextChars) {
        return {
          path: `/values/${key}`,
          message: `"${key}" is ${value.length} characters; the limit is ${limits.maxTextChars}`,
        };
      }
    } else if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        return { path: `/values/${key}`, message: `"${key}" must be a finite number` };
      }
    } else if (Array.isArray(value)) {
      if (value.length > limits.maxListItems) {
        return {
          path: `/values/${key}`,
          message: `"${key}" has ${value.length} items; the limit is ${limits.maxListItems}`,
        };
      }
      if (!value.every((item) => isPrimitive(item))) {
        return { path: `/values/${key}`, message: `"${key}" must be a list of strings, numbers or booleans` };
      }
    } else if (isPlainObject(value)) {
      const entries = Object.entries(value);
      if (entries.length > limits.maxListItems) {
        return {
          path: `/values/${key}`,
          message: `"${key}" has ${entries.length} entries; the limit is ${limits.maxListItems}`,
        };
      }
      if (!entries.every(([, inner]) => isPrimitive(inner))) {
        return { path: `/values/${key}`, message: `"${key}" must map names to strings, numbers or booleans` };
      }
      if (field.marks) {
        // A deck's marks (DECISIONS 88): a card of this deck to the person's word for it, nothing else.
        const wrong = entries.find(
          ([card, mark]) =>
            PROTOTYPE_KEYS.has(card) ||
            !field.options?.includes(card) ||
            !(DECK_MARKS as readonly unknown[]).includes(mark),
        );
        if (wrong) {
          return {
            path: `/values/${key}`,
            message: `"${wrong[0]}": ${JSON.stringify(wrong[1])} is not a mark on a card of this deck (${DECK_MARKS.join(" or ")})`,
          };
        }
        continue;
      }
    } else if (typeof value !== "boolean") {
      return { path: `/values/${key}`, message: `"${key}" has an unsupported value` };
    }
    // A list of files' kept list: offered paths, each once (the composer names each kept and each taken off).
    if (
      field.files &&
      (!Array.isArray(value) ||
        !value.every((item) => typeof item === "string") ||
        new Set(value).size !== value.length)
    ) {
      return { path: `/values/${key}`, message: `"${key}" is a list of the offered files' paths, each once` };
    }
    if (field.options) {
      const chosen = Array.isArray(value) ? value : [value];
      const outside = chosen.find((item) => !field.options?.includes(String(item)));
      if (outside !== undefined) {
        return { path: `/values/${key}`, message: `"${String(outside)}" is not one of the options for "${key}"` };
      }
    }
  }
  return null;
}

/**
 * A press's context against what the card declared on that action (seam S5; live check 2026-10-12, fault 2): every
 * key one the action declares, each value a text, a number, true or false, or a list of them; a key the card wrote
 * literally carries what it wrote. Sized as values are, each text at most `maxTextChars` characters and the whole at
 * most `maxDataBytes` bytes: a context may mirror the card's fields (the A2UI form pattern), and held to less than
 * the values it mirrors, a long answer was refused with words the person could do nothing with.
 */
function checkContext(
  card: CardRecord,
  action: string,
  context: Record<string, unknown>,
  limits: Pick<CardLimits, "maxDataBytes" | "maxTextChars" | "maxListItems">,
): ValueProblem | null {
  const entries = Object.entries(context);
  if (entries.length === 0) {
    return null;
  }
  const bytes = Buffer.byteLength(JSON.stringify(context), "utf8");
  if (bytes > limits.maxDataBytes) {
    return { path: "/context", message: `the context is ${bytes} bytes; the limit is ${limits.maxDataBytes}` };
  }
  const declared = collectActionContexts(card.spec).get(action);
  for (const [key, value] of entries) {
    const entry = PROTOTYPE_KEYS.has(key) ? undefined : declared?.get(key);
    if (!entry) {
      return { path: `/context/${key}`, message: `"${key}" is not in the context the card declared for "${action}"` };
    }
    const plain =
      isPrimitive(value) ||
      (Array.isArray(value) && value.length <= limits.maxListItems && value.every((item) => isPrimitive(item)));
    if (!plain || (typeof value === "number" && !Number.isFinite(value))) {
      return {
        path: `/context/${key}`,
        message: `"${key}" must be a text, a number, true or false, or a list of them`,
      };
    }
    if (typeof value === "string" && value.length > limits.maxTextChars) {
      return {
        path: `/context/${key}`,
        message: `"${key}" is ${value.length} characters; the limit is ${limits.maxTextChars}`,
      };
    }
    if (!entry.bound && !entry.literals.some((literal) => JSON.stringify(literal) === JSON.stringify(value))) {
      return { path: `/context/${key}`, message: `"${key}" is not what the card wrote for "${action}"` };
    }
  }
  return null;
}

function nowIso(now: () => number): string {
  return new Date(now()).toISOString();
}

export function createUiResponseAcceptor(params: {
  store: UiInstancesStore;
  now: () => number;
  limits: Pick<CardLimits, "maxDataBytes" | "maxTextChars" | "maxListItems">;
  rateLimit?: { max: number; windowMs: number };
  pendingTtlMs?: number;
}): UiResponseAcceptor {
  const { store, now } = params;
  const rateLimit = params.rateLimit ?? DEFAULT_PRESS_RATE_LIMIT;
  const pendingTtlMs = params.pendingTtlMs ?? PENDING_PRESS_TTL_MS;
  const presses = new Map<string, number[]>();

  const rateLimited = (uiId: string): number | null => {
    const t = now();
    const recent = (presses.get(uiId) ?? []).filter((at) => t - at < rateLimit.windowMs);
    if (recent.length >= rateLimit.max) {
      const oldest = recent[0] ?? t;
      presses.set(uiId, recent);
      return Math.max(1, oldest + rateLimit.windowMs - t);
    }
    recent.push(t);
    presses.set(uiId, recent);
    return null;
  };

  const reopen = (
    card: CardRecord,
    pressKey: string,
    transcriptPath: string | null,
    values: Record<string, unknown>,
  ): AcceptUiResponseResult => {
    const details = { uiId: card.uiId };
    if (card.state !== "answered") {
      const why =
        card.state === "open"
          ? "This card is open already."
          : card.state === "pending"
            ? "This card is being answered already."
            : "This card is closed.";
      return refuse("not_answered", why, { ...details, state: card.state });
    }
    if (choiceRevealed(card.spec, card.data)) {
      // The person has seen the answer: a question asked again is a new card (DECISIONS 88).
      return refuse("not_answered", "This question's answer has been shown, so it cannot be changed.", {
        ...details,
        state: card.state,
      });
    }
    const before = {
      round: card.round,
      revision: card.revision,
      answeredEntryId: card.answeredEntryId,
      data: card.data,
    };
    const previousPressKey = store.lockInfo(card.uiId)?.pressKey ?? null;
    // Start over: the deck opens on its new round with no marks, in the record itself, so a reload agrees.
    const startedOver = startOverData(card, values);
    const opened = store.transition(card.uiId, "answered", "open", {
      expectRevision: card.revision,
      ...reopenedNumbers(card),
      ...(startedOver ? { data: startedOver } : {}),
      answeredEntryId: null,
      pressKey,
      // In flight until its row lands (the watcher settles it), so a rebuild
      // before then keeps the card open (`store.replaceSession`).
      pendingSince: nowIso(now),
      transcriptPath: transcriptPath ?? undefined,
    });
    if (!opened) {
      return refuse("not_answered", "This card changed while it was being reopened. Check it and try again.", {
        ...details,
        state: store.get(card.uiId)?.state,
      });
    }
    // The press is bound to the answer it withdraws, so its marker carries
    // that answer's round and revision, as every press's marker does.
    const composed = composeUiResponseText({
      card,
      action: REOPEN_ACTION,
      round: before.round,
      revision: before.revision,
      values: startedOver ? values : {},
    });
    return {
      ok: true,
      uiId: card.uiId,
      card: opened,
      message: composed.text,
      marker: composed.marker,
      stamp: { uiId: card.uiId, round: before.round, revision: before.revision, action: REOPEN_ACTION },
      final: false,
      dismissed: false,
      reopened: true,
      release: () => {
        // The change of mind never reached the chat: the answer stands, as it
        // was, unless something else has moved the card since.
        if (store.lockInfo(card.uiId)?.pressKey !== pressKey) {
          return;
        }
        store.transition(card.uiId, "open", "answered", {
          expectRevision: opened.revision,
          round: before.round,
          revision: before.revision,
          ...(startedOver ? { data: before.data } : {}),
          answeredEntryId: before.answeredEntryId,
          pressKey: previousPressKey,
          pendingSince: null,
        });
      },
    };
  };

  return (input) => {
    const response = normalizeUiResponse(input.uiResponse);
    if (!response) {
      return refuse("invalid_request", "The card answer is malformed.");
    }
    const details = { uiId: response.uiId };
    if (!input.operatorConnection) {
      return refuse("not_operator", "Only the operator's own chat can answer a card.", details);
    }
    let card = store.get(response.uiId);
    if (!card) {
      return refuse("unknown_card", "This card is no longer known to the runtime.", details);
    }
    if (card.sessionKey !== input.sessionKey) {
      return refuse("wrong_session", "This card belongs to another chat.", details);
    }
    const declaredActions = collectDeclaredActions(card.spec);
    const isFinal = card.finalActions.includes(response.action);
    const isDismiss = response.action === DISMISS_ACTION;
    const isReopen = response.action === REOPEN_ACTION;
    if (!isFinal && !isDismiss && !isReopen && !declaredActions.has(response.action)) {
      return refuse("unknown_action", `The card has no action called "${response.action}".`, details);
    }
    const values = response.values ?? {};
    if (isReopen && Object.keys(values).length > 0 && !startOverData(card, values)) {
      return refuse(
        "invalid_values",
        "Changing an answer carries no values, except a deck's marks cleared to start over; answer the card again once it is open.",
        {
          ...details,
          path: "/values",
        },
      );
    }
    const context = response.context ?? {};
    if ((isReopen || isDismiss) && Object.keys(context).length > 0) {
      return refuse("invalid_values", "Changing an answer or dismissing a card carries no context.", {
        ...details,
        path: "/context",
      });
    }
    const problem = isReopen
      ? null
      : (checkValues(card, values, params.limits) ?? checkContext(card, response.action, context, params.limits));
    if (problem) {
      return refuse("invalid_values", problem.message, { ...details, path: problem.path });
    }
    // A list of files the chat has not drawn sends no kept list; a skip answers nothing, files included.
    const unsent = isFinal && values[FORM_SKIPPED_KEY] !== true ? unsentFileList(card, values) : undefined;
    if (unsent !== undefined) {
      return refuse(
        "invalid_values",
        "The files to send were not shown yet. Wait until they appear, check them, then send again.",
        { ...details, path: `/values/${unsent}` },
      );
    }
    if (isFinal) {
      // The answer's values are written into the data model when it lands
      // (`watch.ts`), so the card with them must still fit the cap.
      const answeredBytes = Buffer.byteLength(JSON.stringify(answerData(card.data, values)), "utf8");
      if (answeredBytes > params.limits.maxDataBytes) {
        return refuse(
          "invalid_values",
          `the answer would make the card's data ${answeredBytes} bytes; the limit is ${params.limits.maxDataBytes}`,
          { ...details, path: "/values" },
        );
      }
    }
    if (response.round !== card.round) {
      return refuse("stale_round", "The card has moved on since this answer was prepared. Answer it again.", {
        ...details,
        round: card.round,
        revision: card.revision,
      });
    }
    if (response.revision !== card.revision) {
      return refuse("stale_revision", "The card changed since this answer was prepared. Check it and answer again.", {
        ...details,
        round: card.round,
        revision: card.revision,
      });
    }
    if (isReopen) {
      return reopen(card, response.idempotencyKey, input.transcriptPath, values);
    }
    if (card.state === "pending") {
      // A press whose turn was dropped without telling us: give the lock back
      // after the TTL rather than refusing this card for ever.
      const lock = store.lockInfo(card.uiId);
      const since = lock?.pendingSince ? Date.parse(lock.pendingSince) : Number.NaN;
      if (Number.isFinite(since) && now() - since >= pendingTtlMs) {
        card = store.transition(card.uiId, "pending", "open", { pressKey: null, pendingSince: null }) ?? card;
      }
    }
    if (card.state !== "open") {
      const why =
        card.state === "pending"
          ? "This card is being answered already."
          : card.state === "answered"
            ? "This card has been answered already."
            : "This card is closed.";
      return refuse("not_open", why, { ...details, state: card.state });
    }
    if (!isFinal && !isDismiss) {
      const retryAfterMs = rateLimited(card.uiId);
      if (retryAfterMs !== null) {
        return refuse("rate_limited", "Too many presses on this card. Wait a moment and try again.", {
          ...details,
          retryAfterMs,
        });
      }
    }

    const composed = composeUiResponseText({
      card,
      action: response.action,
      round: card.round,
      revision: card.revision,
      values,
      context,
      files: offeredFiles(card, values),
    });
    const pressKey = response.idempotencyKey;
    const stamp: UiResponseStamp = {
      uiId: card.uiId,
      round: card.round,
      revision: card.revision,
      action: response.action,
    };

    if (isDismiss) {
      const closed = store.transition(card.uiId, "open", "closed", {
        expectRevision: card.revision,
        pressKey,
        pendingSince: nowIso(now),
        transcriptPath: input.transcriptPath ?? undefined,
      });
      if (!closed) {
        return refuse("not_open", "This card is being answered already.", {
          ...details,
          state: store.get(card.uiId)?.state,
        });
      }
      return {
        ok: true,
        uiId: card.uiId,
        card: closed,
        message: composed.text,
        marker: composed.marker,
        stamp,
        final: false,
        dismissed: true,
        reopened: false,
        release: () => {
          const info = store.lockInfo(card.uiId);
          if (info?.pressKey === pressKey) {
            store.transition(card.uiId, "closed", "open", { pressKey: null, pendingSince: null });
          }
        },
      };
    }

    if (!isFinal) {
      return {
        ok: true,
        uiId: card.uiId,
        card,
        message: composed.text,
        marker: composed.marker,
        stamp,
        final: false,
        dismissed: false,
        reopened: false,
        release: () => {},
      };
    }

    const pending = store.transition(card.uiId, "open", "pending", {
      expectRevision: card.revision,
      pressKey,
      pendingSince: nowIso(now),
      transcriptPath: input.transcriptPath ?? undefined,
    });
    if (!pending) {
      // The race: another press took the lock between our read and our write.
      return refuse("not_open", "This card is being answered already.", {
        ...details,
        state: store.get(card.uiId)?.state,
      });
    }
    return {
      ok: true,
      uiId: card.uiId,
      card: pending,
      message: composed.text,
      marker: composed.marker,
      stamp,
      final: true,
      dismissed: false,
      reopened: false,
      release: () => {
        const info = store.lockInfo(card.uiId);
        if (info?.pressKey === pressKey) {
          store.transition(card.uiId, "pending", "open", { pressKey: null, pendingSince: null });
        }
      },
    };
  };
}

/**
 * Every pending press older than the TTL goes back to open: the turn that
 * carried it never wrote its row (a crash between the door and the lane, a
 * gateway restart). Called from the read RPCs so a reload after a restart
 * finds an answerable card.
 */
export function settleStalePendingPresses(params: {
  store: UiInstancesStore;
  now: () => number;
  pendingTtlMs?: number;
}): string[] {
  const ttl = params.pendingTtlMs ?? PENDING_PRESS_TTL_MS;
  const reopened: string[] = [];
  for (const row of params.store.listPending()) {
    const since = row.pendingSince ? Date.parse(row.pendingSince) : Number.NaN;
    if (!Number.isFinite(since) || params.now() - since < ttl) {
      continue;
    }
    if (params.store.transition(row.uiId, "pending", "open", { pressKey: null, pendingSince: null })) {
      reopened.push(row.uiId);
    }
  }
  return reopened;
}
