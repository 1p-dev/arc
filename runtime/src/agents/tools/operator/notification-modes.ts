/**
 * Tool: notification_modes (N-09)
 *
 * Lets non-sandboxed agents read and manage a contact's notification modes
 * (defaulting to the primary operator contact):
 *   - get: read card rows (with declarations & availability), saved modes, and active mode
 *   - switch: switch to a named mode or a one-off override in one step (optional forMinutes / endsAt)
 *   - end: end an active timed mode or one-off override and restore the previous mode
 *   - save: create or update a named mode (returns urgent_goes_nowhere warning, A8)
 *   - delete: delete a non-active custom mode
 *
 * Confirm-token boundary (D8 — never a question to the person):
 *   - Operator-started turns switching to a mode with a reachable Urgent channel
 *     succeed in one call with zero confirm and zero question.
 *   - Non-operator turns (contact/hook/cron/api/remote/unreadable), turns another agent's
 *     message started, OR switches/ends/active-mode edits that leave Urgent with nowhere to
 *     go require a bound one-time confirm token and one-line reason
 *     (`agents/confirm/facts-confirm.ts`).
 *   - The operator's own words work in one call, also when their message, or their answer
 *     to a question card, reaches a turn another agent's message started
 *     (`operatorJoinedRun`). It counts for that turn only.
 */

import { operatorJoinedRun } from "../../../channels/operator/operator-answer-run-gate.js";
import { loadConfig } from "../../../config/config.js";
import { isPrimaryOperatorContactId } from "../../../flowdown/runtime/contacts.js";
import {
  ContactModeError,
  createContactMode,
  deleteContactMode,
  endContactMode,
  evaluateModeWarnings,
  findContactModeByIdOrName,
  listContactModes,
  listModeCardRowsForContact,
  MODE_NAME_MAX_LENGTH,
  readModeAfterEnd,
  resolveModeContactId,
  switchContactMode,
  updateContactMode,
  validateModeRoutingTable,
  type ModeActor,
  type ModeOverrideInput,
  type ModeRoutingTable,
} from "../../../notifications/index.js";
import { turnIsInside } from "../../../sessions/message-origin.js";
import { textFromUnknown } from "../../../shared/unknown-text.js";
import { resolveOwnAgentName } from "../../agent-name.js";
import { toolCallConfirmOf } from "../../confirm/call.js";
import { factsConfirm } from "../../confirm/facts-confirm.js";
import { readRunTurnOrigin } from "../../turn-origin.js";
import { TOOL_REFUSAL_RESULT_FIELD } from "../tool-refusal.js";
import { checkOperatorCardToolAccess } from "./card-tool-access.js";

const TOOL_NAME = "notification_modes";
const MAX_FOR_MINUTES = 365 * 24 * 60;

const NotificationModesInput = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: ["get", "switch", "end", "save", "delete"],
      description:
        "get: read channel rows, modes, and active mode. switch: activate a named mode or one-off override. end: end a timed mode/override and restore the previous mode. save: create or update a named mode. delete: remove a non-active custom mode.",
    },
    contactId: {
      type: "string",
      description: "Target contact id. Omit to act on the primary operator contact.",
    },
    mode: {
      type: "string",
      description: "For action=switch: mode id or name (case-insensitive, e.g. 'Sleep', 'Work').",
    },
    modeId: {
      type: "string",
      description: "For action=save (update existing) or action=delete: the mode id.",
    },
    name: {
      type: "string",
      description: "For action=save: mode name.",
    },
    routing: {
      type: "object",
      description:
        "For action=save: routing table with urgent, normal, and low rules ({ channels: string[], strategy: 'all-at-once' | 'best-one' | 'one-after-another', stepWaitMs?: number }).",
      additionalProperties: true,
    },
    instructions: {
      type: "string",
      description: "For action=save: plain instructions for agents while this mode is active (never changes routing).",
    },
    override: {
      type: "object",
      description:
        "For action=switch: one-off routing override without saving a mode ({ name?, routing: { urgent, normal, low }, instructions? }).",
      properties: {
        name: { type: "string" },
        routing: { type: "object", additionalProperties: true },
        instructions: { type: "string" },
      },
      required: ["routing"],
    },
    forMinutes: {
      type: "number",
      description: "For action=switch: optional duration in minutes before returning to the previous mode.",
    },
    endsAt: {
      type: "string",
      description: "For action=switch: optional ISO-8601 end timestamp (mutually exclusive with forMinutes).",
    },
    confirm: {
      type: "string",
      description: "One-time confirm token, when asked.",
    },
    reason: {
      type: "string",
      description: "One-line reason, when confirming.",
    },
  },
} as const;

export type NotificationModesToolOptions = {
  readonly agentId?: string;
  readonly sessionKey?: string;
  readonly runId?: string;
  readonly now?: () => number;
};

function ok(payload: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify({ ok: true, ...payload }, null, 2) }] };
}

function refuse(error: string, message: string, extra?: Record<string, unknown>) {
  return {
    status: "error" as const,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ ok: false, status: "error", error, message, ...extra }, null, 2),
      },
    ],
    details: {
      ok: false as const,
      status: "error" as const,
      error,
      message,
      ...extra,
      [TOOL_REFUSAL_RESULT_FIELD]: true,
    },
  };
}

function fault(error: string, message: string) {
  return {
    status: "error" as const,
    content: [{ type: "text" as const, text: JSON.stringify({ ok: false, status: "error", error, message }, null, 2) }],
    details: { ok: false as const, status: "error" as const, error, message },
  };
}

function buildAgentActor(agentId?: string): ModeActor {
  const id = agentId?.trim() || "agent";
  let label = id;
  try {
    label = resolveOwnAgentName(loadConfig(), id) ?? id;
  } catch {
    label = id;
  }
  return { kind: "agent", id, label };
}

function resolveEndsAt(
  params: Record<string, unknown>,
  nowMs: number,
): { ok: true; endsAt?: string } | { ok: false; error: string; message: string } {
  const hasForMinutes = params.forMinutes !== undefined && params.forMinutes !== null;
  const hasEndsAt = typeof params.endsAt === "string" && params.endsAt.trim().length > 0;
  if (hasForMinutes && hasEndsAt) {
    return { ok: false, error: "invalid_ends_at", message: "Provide either forMinutes or endsAt, not both." };
  }
  if (hasForMinutes) {
    const mins = params.forMinutes;
    if (typeof mins !== "number" || !Number.isFinite(mins) || mins <= 0 || mins > MAX_FOR_MINUTES) {
      return {
        ok: false,
        error: "invalid_ends_at",
        message: `forMinutes must be a positive number up to ${MAX_FOR_MINUTES}.`,
      };
    }
    return { ok: true, endsAt: new Date(nowMs + Math.round(mins * 60_000)).toISOString() };
  }
  if (hasEndsAt) {
    const raw = (params.endsAt as string).trim();
    const parsed = Date.parse(raw);
    if (!Number.isFinite(parsed) || parsed <= nowMs) {
      return { ok: false, error: "invalid_ends_at", message: "endsAt must be a valid future ISO timestamp." };
    }
    return { ok: true, endsAt: new Date(parsed).toISOString() };
  }
  return { ok: true };
}

function trimOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function sanitizeSingleLineName(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MODE_NAME_MAX_LENGTH);
}

function parseOverrideInput(raw: unknown): ModeOverrideInput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (!("routing" in obj)) {
    return null;
  }
  const sanitizedName = typeof obj.name === "string" ? sanitizeSingleLineName(obj.name) : undefined;
  return {
    ...(sanitizedName ? { name: sanitizedName } : {}),
    routing: obj.routing,
    ...(typeof obj.instructions === "string" ? { instructions: obj.instructions } : {}),
  };
}

export function createNotificationModesTool(options: NotificationModesToolOptions = {}) {
  const nowFn = options.now ?? Date.now;
  const defaultAgentId = options.agentId?.trim() || "";
  const defaultSessionKey = options.sessionKey?.trim() || "";
  const runId = options.runId?.trim() || "";

  return {
    name: TOOL_NAME,
    label: "Notification Modes",
    description:
      "Read and switch notification modes on the operator's contact card: read channels, modes, and active mode with action=get; switch to a named mode or timed one-off override with action=switch; end a timed mode with action=end; create, update, or delete custom modes with action=save/delete.",
    parameters: NotificationModesInput,
    async execute(_id: string, params: Record<string, unknown>, ctx?: { agentId?: unknown; sessionKey?: unknown }) {
      const action = params.action as "get" | "switch" | "end" | "save" | "delete" | undefined;
      const nowMs = nowFn();
      const agentId = (typeof ctx?.agentId === "string" && ctx.agentId.trim()) || defaultAgentId;
      const sessionKey = (typeof ctx?.sessionKey === "string" && ctx.sessionKey.trim()) || defaultSessionKey;
      const turn = readRunTurnOrigin(runId || undefined);

      const access = checkOperatorCardToolAccess({
        agentId,
        sessionKey,
        subject: "The operator's notification modes",
        origin: turn.origin,
        refuseOutsideOrigins: true,
      });
      if (!access.ok) {
        return refuse("access_denied", access.message);
      }

      const rawContactId = trimOptionalString(params.contactId);

      try {
        const contactId = resolveModeContactId(rawContactId);
        if (!isPrimaryOperatorContactId(contactId)) {
          return refuse("access_denied", "Notification modes are only managed on the primary operator contact card.");
        }

        if (action === "get") {
          const listed = listContactModes(contactId, { now: nowMs });
          const channels = listModeCardRowsForContact(contactId);
          const activeNamed = listed.active?.modeId
            ? listed.modes.find((m) => m.id === listed.active?.modeId)
            : undefined;
          const activeInstructions = listed.active?.overrideInstructions ?? activeNamed?.instructions ?? "";
          return ok({
            contactId: listed.contactId,
            channels,
            modes: listed.modes,
            active: listed.active,
            activeInstructions,
          });
        }

        const isOperatorTurn = turnIsInside(turn) && (!turn.fromOtherAgent || operatorJoinedRun(runId));
        const notOperatorWhy = turnIsInside(turn)
          ? "another agent's message started this turn"
          : `this turn was not started by the operator (origin: ${turn.origin})`;
        const setBy = buildAgentActor(agentId);
        const confirmState = toolCallConfirmOf(TOOL_NAME, params);
        const confirmSessionKey = sessionKey || `agent:${agentId}:session`;

        if (action === "switch") {
          const modeQuery = trimOptionalString(params.mode);
          const overrideInput = params.override !== undefined ? parseOverrideInput(params.override) : null;
          if ((modeQuery && overrideInput) || (!modeQuery && !overrideInput)) {
            return refuse("invalid_mode_switch", "Provide either mode (a mode id or name) or override, not both.");
          }
          const endsRes = resolveEndsAt(params, nowMs);
          if (!endsRes.ok) {
            return refuse(endsRes.error, endsRes.message);
          }

          let targetModeId: string | undefined;
          let targetOverride: ModeOverrideInput | undefined;
          let targetLabel: string;
          let targetRouting: ModeRoutingTable;
          if (modeQuery) {
            const listed = listContactModes(contactId, { now: nowMs });
            void listed;
            const found = findContactModeByIdOrName(contactId, modeQuery);
            if (!found) {
              return refuse("mode_not_found", `No notification mode named "${modeQuery}" exists on this contact card.`);
            }
            targetModeId = found.id;
            targetLabel = found.name;
            targetRouting = found.routing;
          } else if (overrideInput) {
            const validated = validateModeRoutingTable(overrideInput.routing);
            if (!validated.ok) {
              return refuse(validated.error, validated.message);
            }
            targetOverride = overrideInput;
            targetLabel = overrideInput.name?.trim() || "One-off override";
            targetRouting = validated.routing;
          } else {
            return refuse("invalid_mode_switch", "Provide either mode (a mode id or name) or override, not both.");
          }

          const cardRows = listModeCardRowsForContact(contactId);
          const preWarnings = evaluateModeWarnings(targetRouting, cardRows);
          const urgentGoesNowhere = preWarnings.some((w) => w.code === "urgent_goes_nowhere");

          let recordConfirmed: (() => void) | undefined;
          if (!isOperatorTurn || urgentGoesNowhere) {
            const reasons: string[] = [];
            if (!isOperatorTurn) {
              reasons.push(notOperatorWhy);
            }
            if (urgentGoesNowhere) {
              reasons.push("Urgent notifications would have no reachable channel");
            }
            const verdict = factsConfirm(
              {
                kind: "notifications:mode-switch",
                confirm: confirmState,
                sessionKey: confirmSessionKey,
                runId: runId || "no-run",
                fingerprint: JSON.stringify({
                  contactId,
                  target: targetModeId ?? "override",
                  urgentGoesNowhere,
                  isOperatorTurn,
                  origin: turn.origin,
                }),
                facts: `switch notification mode to "${targetLabel}" while ${reasons.join(" and ")}`,
                summary: `switch notification mode to "${targetLabel}" (${reasons.join("; ")})`,
                intent: "switch the notification mode",
                why: "you are switching the notification mode",
                factsChanged:
                  "the turn origin or target mode's reachable Urgent channels changed since the token was issued",
                data: {
                  contactId,
                  mode: targetModeId ?? "override",
                  modeName: targetLabel,
                  urgentGoesNowhere,
                  origin: turn.origin,
                },
              },
              nowMs,
            );
            if (!verdict.ok) {
              return refuse(verdict.error, verdict.message);
            }
            recordConfirmed = verdict.recordConfirmed;
          }

          const result = switchContactMode({
            contactId,
            ...(targetModeId ? { modeId: targetModeId } : { override: targetOverride }),
            ...(endsRes.endsAt ? { endsAt: endsRes.endsAt } : {}),
            setBy,
            cardRows,
            now: nowMs,
          });
          recordConfirmed?.();

          const untilClause = result.active.endsAt ? ` until ${result.active.endsAt}` : "";
          const isQuieterMode = targetRouting.normal.channels.length === 0;
          return ok({
            contactId,
            active: result.active,
            previous: result.previous,
            warnings: result.warnings,
            tellPerson: `Tell the person in one line that their notification mode is now "${result.active.modeName}"${untilClause}.`,
            ...(isQuieterMode
              ? {
                  note: "Switching into a quieter mode cancels remaining escalation steps for already-open Normal items; items stay in the inbox and nothing held is re-sent when the mode ends.",
                }
              : {}),
          });
        }

        if (action === "end") {
          const next = readModeAfterEnd(contactId, nowMs);
          const nextWarnings = next ? evaluateModeWarnings(next.routing, listModeCardRowsForContact(contactId)) : [];
          const urgentGoesNowhere = nextWarnings.some((w) => w.code === "urgent_goes_nowhere");
          let recordConfirmed: (() => void) | undefined;
          if (next !== undefined && (!isOperatorTurn || urgentGoesNowhere)) {
            const reasons = [
              ...(isOperatorTurn ? [] : [notOperatorWhy]),
              ...(urgentGoesNowhere ? ["Urgent notifications would have no reachable channel"] : []),
            ];
            const verdict = factsConfirm(
              {
                kind: "notifications:mode-end",
                confirm: confirmState,
                sessionKey: confirmSessionKey,
                runId: runId || "no-run",
                fingerprint: JSON.stringify({
                  contactId,
                  target: next?.id,
                  urgentGoesNowhere,
                  isOperatorTurn,
                  origin: turn.origin,
                }),
                facts: `end the active notification mode while ${reasons.join(" and ")}`,
                summary: `end the active notification mode (${reasons.join("; ")})`,
                intent: "end the active mode",
                why: "you are ending the notification mode",
                factsChanged:
                  "the turn origin, the mode it returns to or its Urgent channels changed since the token was issued",
                data: { contactId, returnsTo: next?.id ?? null, urgentGoesNowhere, origin: turn.origin },
              },
              nowMs,
            );
            if (!verdict.ok) {
              return refuse(verdict.error, verdict.message);
            }
            recordConfirmed = verdict.recordConfirmed;
          }

          const result = endContactMode({ contactId, setBy, now: nowMs });
          recordConfirmed?.();
          return ok({
            contactId,
            ended: result.ended,
            active: result.active,
            ...(result.ended && result.active
              ? {
                  tellPerson: `Tell the person in one line that their notification mode returned to "${result.active.modeName}".`,
                }
              : {}),
          });
        }

        if (action === "save") {
          const modeId = trimOptionalString(params.modeId);
          const name = typeof params.name === "string" ? params.name : undefined;
          const instructions = typeof params.instructions === "string" ? params.instructions : undefined;
          const cardRows = listModeCardRowsForContact(contactId);

          let urgentGoesNowhere = false;
          let isActiveMode = false;
          if (params.routing !== undefined) {
            const validated = validateModeRoutingTable(params.routing);
            if (!validated.ok) {
              return refuse(validated.error, validated.message);
            }
            urgentGoesNowhere = evaluateModeWarnings(validated.routing, cardRows).some(
              (w) => w.code === "urgent_goes_nowhere",
            );
            if (modeId) {
              const listed = listContactModes(contactId, { now: nowMs });
              isActiveMode = listed.active?.modeId === modeId;
            }
          }

          let recordConfirmed: (() => void) | undefined;
          if (!isOperatorTurn || (isActiveMode && urgentGoesNowhere)) {
            const reasons: string[] = [];
            if (!isOperatorTurn) {
              reasons.push(notOperatorWhy);
            }
            if (isActiveMode && urgentGoesNowhere) {
              reasons.push("this is the active mode and Urgent notifications would have no reachable channel");
            }
            const verdict = factsConfirm(
              {
                kind: "notifications:mode-save",
                confirm: confirmState,
                sessionKey: confirmSessionKey,
                runId: runId || "no-run",
                fingerprint: JSON.stringify({
                  contactId,
                  modeId: modeId ?? "new",
                  isActiveMode,
                  urgentGoesNowhere,
                  origin: turn.origin,
                }),
                facts: `save notification mode "${name ?? modeId ?? "mode"}" while ${reasons.join(" and ")}`,
                summary: `save notification mode (${reasons.join("; ")})`,
                intent: "save this notification mode",
                why: "you are saving this notification mode",
                factsChanged: "the mode state or reachable Urgent channels changed since the token was issued",
                data: { contactId, modeId: modeId ?? null, name: name ?? null, isActiveMode, urgentGoesNowhere },
              },
              nowMs,
            );
            if (!verdict.ok) {
              return refuse(verdict.error, verdict.message);
            }
            recordConfirmed = verdict.recordConfirmed;
          }

          if (modeId) {
            const saved = updateContactMode({
              contactId,
              modeId,
              ...(name !== undefined ? { name } : {}),
              ...(params.routing !== undefined ? { routing: params.routing } : {}),
              ...(instructions !== undefined ? { instructions } : {}),
              cardRows,
              now: nowMs,
            });
            recordConfirmed?.();
            return ok({ contactId, mode: saved.mode, warnings: saved.warnings });
          }

          if (!name?.trim()) {
            return refuse("mode_name_required", "Give a name for the new mode.");
          }
          if (params.routing === undefined) {
            return refuse("invalid_mode_routing", "Give a routing table (urgent, normal, low) for the new mode.");
          }
          const saved = createContactMode({
            contactId,
            name,
            routing: params.routing,
            ...(instructions !== undefined ? { instructions } : {}),
            cardRows,
            now: nowMs,
          });
          recordConfirmed?.();
          return ok({ contactId, mode: saved.mode, warnings: saved.warnings });
        }

        if (action === "delete") {
          const modeId = trimOptionalString(params.modeId);
          if (!modeId) {
            return refuse("mode_not_found", "Provide modeId to delete a mode.");
          }
          let recordConfirmed: (() => void) | undefined;
          if (!isOperatorTurn) {
            const verdict = factsConfirm(
              {
                kind: "notifications:mode-delete",
                confirm: confirmState,
                sessionKey: confirmSessionKey,
                runId: runId || "no-run",
                fingerprint: JSON.stringify({ contactId, modeId, origin: turn.origin }),
                facts: `delete notification mode "${modeId}" while ${notOperatorWhy}`,
                summary: `delete notification mode "${modeId}" (${notOperatorWhy})`,
                intent: "delete this notification mode",
                why: "you are deleting this notification mode",
                factsChanged: "the turn origin changed since the token was issued",
                data: { contactId, modeId, origin: turn.origin },
              },
              nowMs,
            );
            if (!verdict.ok) {
              return refuse(verdict.error, verdict.message);
            }
            recordConfirmed = verdict.recordConfirmed;
          }
          const result = deleteContactMode({ contactId, modeId, now: nowMs });
          recordConfirmed?.();
          return ok({ contactId, deleted: result.deleted });
        }

        return refuse(
          "invalid_action",
          `Unknown action "${typeof action === "string" ? action : ""}". Use get, switch, end, save, or delete.`,
        );
      } catch (err) {
        if (err instanceof ContactModeError) {
          return refuse(err.code, err.message);
        }
        return fault("notification_modes_failed", textFromUnknown(err));
      }
    },
  };
}
