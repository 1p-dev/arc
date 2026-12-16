/**
 * The Admin > Communications page's phone-line methods, thin over the
 * telephony code and owner-only like `phoneLine.end` (gateway-methods.ts):
 *
 * - `phoneLine.list`: every line as the `phone_line` tool's `list` shows it
 *   (describe.ts) plus its control recipe, never a secret value.
 * - `phoneLine.calls`: the calls table newest first, cursor-paged on
 *   `started_at` then `id`, each row saying whether the call is still live
 *   in the voice session registry.
 * - `phoneLine.update`: a line's settings in place, validated and refused
 *   exactly as the tool's `update` is, because both call `updatePhoneLine`.
 * - `phoneLine.test`: the tool's checklist (`checkPhoneLine`).
 * - `phoneLine.remove`: the tool's `remove`, with the same `confirm` gate.
 *
 * Nothing here holds state or validates on its own; a refusal the page shows
 * is the runtime's own wording.
 */
import { ADMIN_SCOPE } from "../../gateway/method-scopes.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import { getVoiceSession } from "../sessions.js";
import { describePhoneLine } from "./describe.js";
import {
  type CallsPageCursor,
  getPhoneLine,
  listCalls,
  listPhoneLines,
  type PhoneCallRecord,
  type PhoneLineRecord,
} from "./line-store.js";
import {
  checkPhoneLine,
  PHONE_LINE_FIXED_FIELDS,
  PHONE_LINE_UPDATABLE_FIELDS,
  phoneLineUrls,
  removePhoneLine,
  updatePhoneLine,
  type UpdatePhoneLineInput,
} from "./lines.js";
import { getOwnerPinLockedUntil, validateOwnerPin } from "./owner-pin.js";
import { clearOwnerPin, getOwnerPinMetadata, setOwnerPin } from "./secrets.js";

const log = createSubsystemLogger("phone-lines");

/** The page asks for 50 at a time; nothing gets more than 200 in one answer. */
export const PHONE_CALLS_DEFAULT_PAGE_SIZE = 50;
export const PHONE_CALLS_MAX_PAGE_SIZE = 200;

export type PhoneLineAdminDeps = {
  listPhoneLines: typeof listPhoneLines;
  getPhoneLine: typeof getPhoneLine;
  listCalls: typeof listCalls;
  phoneLineUrls: typeof phoneLineUrls;
  getVoiceSession: typeof getVoiceSession;
  updatePhoneLine: typeof updatePhoneLine;
  checkPhoneLine: typeof checkPhoneLine;
  removePhoneLine: typeof removePhoneLine;
  getOwnerPinMetadata: typeof getOwnerPinMetadata;
  setOwnerPin: typeof setOwnerPin;
  clearOwnerPin: typeof clearOwnerPin;
  getOwnerPinLockedUntil: typeof getOwnerPinLockedUntil;
  now: () => number;
};

const DEFAULT_DEPS: PhoneLineAdminDeps = {
  listPhoneLines,
  getPhoneLine,
  listCalls,
  phoneLineUrls,
  getVoiceSession,
  updatePhoneLine,
  checkPhoneLine,
  removePhoneLine,
  getOwnerPinMetadata,
  setOwnerPin,
  clearOwnerPin,
  getOwnerPinLockedUntil,
  now: () => Date.now(),
};

type Respond = (ok: boolean, payload?: unknown, error?: { code: string; message: string }) => void;
type HandlerOptions = {
  params?: Record<string, unknown>;
  respond: Respond;
  client?: { connect?: { scopes?: unknown } } | null;
};
type Handler = (options: HandlerOptions) => Promise<void>;

/** One call as the admin page lists it. No token and no secret: the provider's id and our row id name the call. */
export type PhoneCallSummary = {
  id: string;
  providerCallId?: string;
  lineId: string;
  lineName?: string;
  agentId?: string;
  direction: "inbound" | "outbound";
  from?: string;
  to?: string;
  startedAt: number;
  lastTurnAt: number;
  endedAt?: number;
  /** Ended calls only: `endedAt - startedAt`. */
  durationMs?: number;
  /** How the call ended: the resolved outcome the exit stores on the row, the same word the chat's ended entry carries. */
  outcome?: string;
  /** The provider's own end reason, verbatim, when its event carried one. */
  providerReason?: string;
  /** The chat the call landed in; the page links to it. */
  sessionKey: string;
  /** True while the voice session registry still holds this call. */
  live: boolean;
};

function isOwner(client: HandlerOptions["client"]): boolean {
  const scopes = client?.connect?.scopes;
  return Array.isArray(scopes) && scopes.includes(ADMIN_SCOPE);
}

function refuseNonOwner(respond: Respond): void {
  respond(false, undefined, {
    code: "phone_line_owner_only",
    message: "Only the operator can manage phone lines.",
  });
}

function readString(params: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = params?.[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function notFound(respond: Respond, lineId: string): void {
  respond(false, undefined, { code: "phone_line_not_found", message: `No phone line "${lineId}" is registered.` });
}

function requireLine(
  params: Record<string, unknown> | undefined,
  respond: Respond,
  deps: PhoneLineAdminDeps,
): PhoneLineRecord | undefined {
  const lineId = readString(params, "lineId", "line");
  if (!lineId) {
    respond(false, undefined, { code: "phone_line_missing_line", message: "Provide lineId." });
    return undefined;
  }
  const line = deps.getPhoneLine(lineId);
  if (!line) {
    notFound(respond, lineId);
    return undefined;
  }
  return line;
}

// ---------------------------------------------------------------------------
// Cursor: the last row's sort key, opaque to the page.

export function encodeCallsCursor(cursor: CallsPageCursor): string {
  return Buffer.from(JSON.stringify({ s: cursor.startedAt, i: cursor.id }), "utf8").toString("base64url");
}

export function decodeCallsCursor(raw: unknown): CallsPageCursor | undefined {
  if (typeof raw !== "string" || !raw.trim()) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(Buffer.from(raw.trim(), "base64url").toString("utf8")) as { s?: unknown; i?: unknown };
    if (typeof parsed?.s === "number" && Number.isFinite(parsed.s) && typeof parsed.i === "string" && parsed.i) {
      return { startedAt: parsed.s, id: parsed.i };
    }
  } catch {
    // fall through: not one of ours
  }
  return undefined;
}

/**
 * The tool's projection plus the control recipe itself. The tool's `list`
 * answers non-owner turns too, so it shows only the recipe's action names;
 * these methods answer the operator, whose editor needs the recipe to edit.
 */
function describeLineForOwner(line: PhoneLineRecord, deps: PhoneLineAdminDeps): Record<string, unknown> {
  return {
    ...describePhoneLine(line, deps.phoneLineUrls(line.lineId)),
    ...(line.control ? { control: line.control } : {}),
  };
}

export function summarizePhoneCall(
  row: PhoneCallRecord,
  line: Pick<PhoneLineRecord, "name" | "agentId"> | undefined,
  live: boolean,
): PhoneCallSummary {
  return {
    id: row.id,
    ...(row.providerCallId ? { providerCallId: row.providerCallId } : {}),
    lineId: row.lineId,
    ...(line?.name ? { lineName: line.name } : {}),
    ...(line?.agentId ? { agentId: line.agentId } : {}),
    direction: row.direction,
    ...(row.from ? { from: row.from } : {}),
    ...(row.to ? { to: row.to } : {}),
    startedAt: row.startedAt,
    lastTurnAt: row.lastTurnAt,
    ...(row.endedAt === undefined
      ? {}
      : { endedAt: row.endedAt, durationMs: Math.max(0, row.endedAt - row.startedAt) }),
    ...(row.outcome ? { outcome: row.outcome } : {}),
    ...(row.providerReason ? { providerReason: row.providerReason } : {}),
    sessionKey: row.sessionKey,
    live,
  };
}

// ---------------------------------------------------------------------------
// Handlers, exported so each can be driven without a gateway.

export function createPhoneLineListHandler(deps: Partial<PhoneLineAdminDeps> = {}): Handler {
  const resolved: PhoneLineAdminDeps = { ...DEFAULT_DEPS, ...deps };
  return async ({ respond, client }) => {
    if (!isOwner(client)) {
      refuseNonOwner(respond);
      return;
    }
    const lines = resolved.listPhoneLines().map((line) => describeLineForOwner(line, resolved));
    respond(true, { lines });
  };
}

export function createPhoneLineCallsHandler(deps: Partial<PhoneLineAdminDeps> = {}): Handler {
  const resolved: PhoneLineAdminDeps = { ...DEFAULT_DEPS, ...deps };
  return async ({ params, respond, client }) => {
    if (!isOwner(client)) {
      refuseNonOwner(respond);
      return;
    }
    const rawLimit = params?.limit;
    const limit =
      typeof rawLimit === "number" && Number.isFinite(rawLimit) && rawLimit >= 1
        ? Math.min(PHONE_CALLS_MAX_PAGE_SIZE, Math.floor(rawLimit))
        : PHONE_CALLS_DEFAULT_PAGE_SIZE;
    const rawCursor = params?.cursor;
    const before = decodeCallsCursor(rawCursor);
    if (rawCursor !== undefined && rawCursor !== null && rawCursor !== "" && !before) {
      respond(false, undefined, {
        code: "phone_line_bad_cursor",
        message: "That cursor is not one this runtime handed out; start from the first page.",
      });
      return;
    }
    const lineId = readString(params, "lineId", "line");
    // One more than the page: its presence says there is a next page, and it is not returned.
    const rows = resolved.listCalls({ ...(lineId ? { lineId } : {}), limit: limit + 1, ...(before ? { before } : {}) });
    const page = rows.slice(0, limit);
    const linesById = new Map<string, PhoneLineRecord>();
    const calls = page.map((row) => {
      let line = linesById.get(row.lineId);
      if (!line && !linesById.has(row.lineId)) {
        line = resolved.getPhoneLine(row.lineId);
        if (line) {
          linesById.set(row.lineId, line);
        }
      }
      const callId = row.providerCallId ?? row.callToken;
      const live =
        row.endedAt === undefined &&
        Boolean(callId) &&
        resolved.getVoiceSession({ sessionKey: row.sessionKey, callId }) !== undefined;
      return summarizePhoneCall(row, line, live);
    });
    const last = page.at(-1);
    respond(true, {
      calls,
      pageSize: limit,
      ...(rows.length > limit && last
        ? { nextCursor: encodeCallsCursor({ startedAt: last.startedAt, id: last.id }) }
        : {}),
    });
  };
}

/** The same patch the tool builds: a field given replaces the stored one, `null` clears where clearing is allowed. */
function readUpdatePatch(params: Record<string, unknown> | undefined, lineId: string): UpdatePhoneLineInput {
  const patch: UpdatePhoneLineInput = { lineId };
  const name = params?.name;
  if (name !== undefined) {
    patch.name = name === null || name === "" ? null : name;
  }
  if (params?.mode !== undefined) {
    patch.mode = params.mode;
  }
  if (params?.numbers !== undefined) {
    patch.numbers = params.numbers;
  }
  if (params?.operatorNumbers !== undefined) {
    patch.operatorNumbers = params.operatorNumbers;
  }
  if (params?.control !== undefined) {
    patch.control = params.control;
  }
  const flushToken = params?.flushToken;
  if (flushToken !== undefined) {
    patch.flushToken = flushToken === null || flushToken === "" ? null : flushToken;
  }
  if (params?.callerChats !== undefined) {
    patch.callerChats = params.callerChats;
  }
  if (params?.bindings !== undefined) {
    patch.bindings = params.bindings;
  }
  return patch;
}

export const PHONE_LINE_FIXED_MESSAGE = `${PHONE_LINE_FIXED_FIELDS.join(", ")} cannot be updated: the provider keeps the key and the webhook secret it was given. To change those, remove the line and register it again.`;

export function createPhoneLineUpdateHandler(deps: Partial<PhoneLineAdminDeps> = {}): Handler {
  const resolved: PhoneLineAdminDeps = { ...DEFAULT_DEPS, ...deps };
  return async ({ params, respond, client }) => {
    if (!isOwner(client)) {
      refuseNonOwner(respond);
      return;
    }
    const line = requireLine(params, respond, resolved);
    if (!line) {
      return;
    }
    const patch = readUpdatePatch(params, line.lineId);
    if (Object.keys(patch).length === 1) {
      respond(false, undefined, {
        code: "phone_line_nothing_to_update",
        message: `update needs at least one of ${PHONE_LINE_UPDATABLE_FIELDS.join(", ")}. ${PHONE_LINE_FIXED_FIELDS.join(", ")} cannot change: remove the line and register it again for those.`,
      });
      return;
    }
    let result: ReturnType<typeof updatePhoneLine>;
    try {
      result = resolved.updatePhoneLine(patch);
    } catch (error) {
      // The service's own refusal, worded for the operator (a number not in E.164, a chat of another agent, ...).
      respond(false, undefined, {
        code: "phone_line_invalid",
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    log.info(`phoneLine.update ${line.lineId} changed ${result.changed.join(", ") || "nothing"}`);
    respond(true, {
      line: describeLineForOwner(result.line, resolved),
      changed: result.changed,
      fixed: PHONE_LINE_FIXED_MESSAGE,
    });
  };
}

export function createPhoneLineTestHandler(deps: Partial<PhoneLineAdminDeps> = {}): Handler {
  const resolved: PhoneLineAdminDeps = { ...DEFAULT_DEPS, ...deps };
  return async ({ params, respond, client }) => {
    if (!isOwner(client)) {
      refuseNonOwner(respond);
      return;
    }
    const line = requireLine(params, respond, resolved);
    if (!line) {
      return;
    }
    const result = resolved.checkPhoneLine(line);
    respond(true, {
      lineId: line.lineId,
      ok: result.ok,
      checks: result.checks,
      ...(result.ok
        ? { note: "The plumbing on this instance is complete. The provider side is proved by placing one call." }
        : {}),
    });
  };
}

export function createPhoneLineRemoveHandler(deps: Partial<PhoneLineAdminDeps> = {}): Handler {
  const resolved: PhoneLineAdminDeps = { ...DEFAULT_DEPS, ...deps };
  return async ({ params, respond, client }) => {
    if (!isOwner(client)) {
      refuseNonOwner(respond);
      return;
    }
    const line = requireLine(params, respond, resolved);
    if (!line) {
      return;
    }
    if (params?.confirm !== true) {
      respond(false, undefined, {
        code: "phone_line_confirm_required",
        message: `remove revokes the key for line ${line.lineId} at once and drops its webhook; call again with confirm: true.`,
      });
      return;
    }
    const result = await resolved.removePhoneLine(line.lineId);
    log.info(`phoneLine.remove ${line.lineId} removed=${result.removed}`);
    respond(true, { removed: result.removed, lineId: line.lineId });
  };
}

export function createPhoneLinesPinStatusHandler(deps: Partial<PhoneLineAdminDeps> = {}): Handler {
  const resolved: PhoneLineAdminDeps = { ...DEFAULT_DEPS, ...deps };
  return async ({ respond, client }) => {
    if (!isOwner(client)) {
      refuseNonOwner(respond);
      return;
    }
    const meta = await resolved.getOwnerPinMetadata();
    const lockedUntil = resolved.getOwnerPinLockedUntil(resolved.now());
    const hasOperatorNumbers = resolved.listPhoneLines().some((line) => line.operatorNumbers.length > 0);
    respond(true, {
      set: meta.set,
      ...(meta.updatedAt !== undefined ? { updatedAt: meta.updatedAt } : {}),
      ...(lockedUntil !== undefined ? { lockedUntil } : {}),
      hasOperatorNumbers,
    });
  };
}

export function createPhoneLinesPinSetHandler(deps: Partial<PhoneLineAdminDeps> = {}): Handler {
  const resolved: PhoneLineAdminDeps = { ...DEFAULT_DEPS, ...deps };
  return async ({ params, respond, client }) => {
    if (!isOwner(client)) {
      refuseNonOwner(respond);
      return;
    }
    const rawPin = typeof params?.pin === "string" ? params.pin.trim() : "";
    if (params?.confirmPin !== undefined) {
      const confirmPin = typeof params.confirmPin === "string" ? params.confirmPin.trim() : "";
      if (confirmPin !== rawPin) {
        respond(false, undefined, {
          code: "phone_pin_mismatch",
          message: "The two PIN entries do not match.",
        });
        return;
      }
    }
    const operatorNumbers = resolved.listPhoneLines().flatMap((line) => line.operatorNumbers);
    const valid = validateOwnerPin(rawPin, operatorNumbers);
    if (!valid.ok) {
      respond(false, undefined, {
        code: "phone_pin_invalid",
        message: valid.reason,
      });
      return;
    }
    try {
      const result = await resolved.setOwnerPin(rawPin, resolved.now());
      // Never log the PIN value or its length.
      log.info("phoneLines.pin.set updated");
      respond(true, { set: true, updatedAt: result.updatedAt });
    } catch (error) {
      log.warn(`phoneLines.pin.set failed: ${error instanceof Error ? error.message : String(error)}`);
      respond(false, undefined, {
        code: "phone_pin_store_failed",
        message: "Could not save the phone PIN in the Vault.",
      });
    }
  };
}

export function createPhoneLinesPinClearHandler(deps: Partial<PhoneLineAdminDeps> = {}): Handler {
  const resolved: PhoneLineAdminDeps = { ...DEFAULT_DEPS, ...deps };
  return async ({ respond, client }) => {
    if (!isOwner(client)) {
      refuseNonOwner(respond);
      return;
    }
    try {
      const result = await resolved.clearOwnerPin();
      log.info(`phoneLines.pin.clear cleared=${result.cleared}`);
      respond(true, { set: false, cleared: result.cleared });
    } catch (error) {
      log.warn(`phoneLines.pin.clear failed: ${error instanceof Error ? error.message : String(error)}`);
      respond(false, undefined, {
        code: "phone_pin_clear_failed",
        message: "Could not remove the phone PIN.",
      });
    }
  };
}

export function registerPhoneLineAdminMethods(api: PlayerOnePluginApi, deps: Partial<PhoneLineAdminDeps> = {}): void {
  api.registerGatewayMethod("phoneLine.list", createPhoneLineListHandler(deps) as never);
  api.registerGatewayMethod("phoneLine.calls", createPhoneLineCallsHandler(deps) as never);
  api.registerGatewayMethod("phoneLine.update", createPhoneLineUpdateHandler(deps) as never);
  api.registerGatewayMethod("phoneLine.test", createPhoneLineTestHandler(deps) as never);
  api.registerGatewayMethod("phoneLine.remove", createPhoneLineRemoveHandler(deps) as never);
  api.registerGatewayMethod("phoneLines.pin.status", createPhoneLinesPinStatusHandler(deps) as never);
  api.registerGatewayMethod("phoneLines.pin.set", createPhoneLinesPinSetHandler(deps) as never);
  api.registerGatewayMethod("phoneLines.pin.clear", createPhoneLinesPinClearHandler(deps) as never);
}
