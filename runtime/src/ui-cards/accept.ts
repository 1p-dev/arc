import { composeUiResponseText } from "./compose.js";
import { isUiId } from "./ids.js";
import { collectDeclaredActions, collectDeclaredFields, readDataPath } from "./spec-fields.js";
import type { UiResponseStamp } from "./stamp.js";
import type { UiInstancesStore } from "./store.js";
import { type CardLimits, type CardRecord, DISMISS_ACTION, type UiResponse } from "./types.js";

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
 * without an answer. A dropped turn calls `release()`, which gives the lock
 * back so the answer is not lost with it.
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
  /** What the user entry carries as `__openclaw.uiResponse`: the press, by card, round, revision and action. */
  stamp: UiResponseStamp;
  /** A final action took the lock; a non-final one did not. */
  final: boolean;
  dismissed: boolean;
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

/** A pending press older than this with no row to show for it is treated as dropped. */
export const PENDING_PRESS_TTL_MS = 2 * 60 * 1000;

export const DEFAULT_PRESS_RATE_LIMIT = { max: 30, windowMs: 60 * 1000 } as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function refuse(reason: UiResponseRefusalReason, message: string, details: UiResponseRefusal["details"] = {}): UiResponseRefusal {
  return { ok: false, reason, message, details };
}

/** The `uiResponse` parameter as the composer sends it, or undefined when malformed. */
export function normalizeUiResponse(raw: unknown): UiResponse | undefined {
  if (!isPlainObject(raw)) {
    return undefined;
  }
  const { uiId, round, revision, action, values, idempotencyKey } = raw;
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
  if (typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
    return undefined;
  }
  return {
    uiId,
    round: round as number,
    revision: revision as number,
    action: action.trim(),
    ...(values ? { values } : {}),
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
      return { path: `/values/${key}`, message: `"${key}" is not a field of this card` };
    }
    const seeded = readDataPath(card.data, `/${key}`);
    if (seeded !== undefined && seeded !== null && jsonType(seeded) !== jsonType(value)) {
      return { path: `/values/${key}`, message: `"${key}" must be a ${jsonType(seeded)}, not a ${jsonType(value)}` };
    }
    if (typeof value === "string") {
      if (value.length > limits.maxTextChars) {
        return { path: `/values/${key}`, message: `"${key}" is ${value.length} characters; the limit is ${limits.maxTextChars}` };
      }
    } else if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        return { path: `/values/${key}`, message: `"${key}" must be a finite number` };
      }
    } else if (Array.isArray(value)) {
      if (value.length > limits.maxListItems) {
        return { path: `/values/${key}`, message: `"${key}" has ${value.length} items; the limit is ${limits.maxListItems}` };
      }
      if (!value.every((item) => isPrimitive(item))) {
        return { path: `/values/${key}`, message: `"${key}" must be a list of strings, numbers or booleans` };
      }
    } else if (isPlainObject(value)) {
      const entries = Object.entries(value);
      if (entries.length > limits.maxListItems) {
        return { path: `/values/${key}`, message: `"${key}" has ${entries.length} entries; the limit is ${limits.maxListItems}` };
      }
      if (!entries.every(([, inner]) => isPrimitive(inner))) {
        return { path: `/values/${key}`, message: `"${key}" must map names to strings, numbers or booleans` };
      }
    } else if (typeof value !== "boolean") {
      return { path: `/values/${key}`, message: `"${key}" has an unsupported value` };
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
    if (!isFinal && !isDismiss && !declaredActions.has(response.action)) {
      return refuse("unknown_action", `The card has no action called "${response.action}".`, details);
    }
    const values = response.values ?? {};
    const problem = checkValues(card, values, params.limits);
    if (problem) {
      return refuse("invalid_values", problem.message, { ...details, path: problem.path });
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
    });
    const pressKey = response.idempotencyKey;
    const stamp: UiResponseStamp = { uiId: card.uiId, round: card.round, revision: card.revision, action: response.action };

    if (isDismiss) {
      const closed = store.transition(card.uiId, "open", "closed", {
        expectRevision: card.revision,
        pressKey,
        transcriptPath: input.transcriptPath ?? undefined,
      });
      if (!closed) {
        return refuse("not_open", "This card is being answered already.", { ...details, state: store.get(card.uiId)?.state });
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
        release: () => {
          const info = store.lockInfo(card.uiId);
          if (info?.pressKey === pressKey) {
            store.transition(card.uiId, "closed", "open", { pressKey: null });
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
      return refuse("not_open", "This card is being answered already.", { ...details, state: store.get(card.uiId)?.state });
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
export function settleStalePendingPresses(params: { store: UiInstancesStore; now: () => number; pendingTtlMs?: number }): string[] {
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
