/**
 * `contacts.modes.*` gateway RPC handlers (notifications plan Round 2, N-06).
 *
 * All seven methods require `WRITE_SCOPE` (registered in `method-scopes.ts`,
 * matching `contacts.*`) and default `contactId` to the primary operator card
 * when omitted:
 *
 *   contacts.modes.list   - { contactId? } -> { contactId, modes, active }
 *   contacts.modes.get    - { contactId?, modeId? } -> { contactId, mode, active }
 *   contacts.modes.create - { contactId?, name, routing, instructions? } -> { mode, warnings }
 *   contacts.modes.update - { contactId?, modeId, name?, routing?, instructions? } -> { mode, warnings }
 *   contacts.modes.delete - { contactId?, modeId } -> { deleted }
 *   contacts.modes.switch - { contactId?, modeId?, override?, endsAt?, setBy? } -> { active, previous, warnings }
 *   contacts.modes.end    - { contactId? } -> { active, ended }
 *
 * The five writes on the primary operator card (also when `contactId` is left out) ask the owner flag
 * (`isOwnerOperatorCaller`): the card's modes decide where the operator's alerts go, so a write-only device or an app
 * no owner minted can't switch, end or rewrite them.
 */

import { appCallerKey, appResolverName } from "../../apps/permissions/index.js";
import { isPrimaryOperatorContactId } from "../../flowdown/runtime/contacts.js";
import type { ModeActor } from "../../notifications/modes-contract.js";
import {
  ContactModeError,
  createContactMode,
  deleteContactMode,
  endContactMode,
  getContactMode,
  listContactModes,
  resolveModeContactId,
  switchContactMode,
  updateContactMode,
  type ModeOverrideInput,
} from "../../notifications/modes-store.js";
import { resolveCallerIdentity } from "../api-key-caller.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayClient, GatewayRequestHandlers, RespondFn } from "./types.js";

function readParamsObject(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  return raw as Record<string, unknown>;
}

function optionalString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function fail(respond: RespondFn, code: string, message: string): void {
  respond(false, { error: code, message }, errorShape(ErrorCodes.INVALID_REQUEST, message, { details: { code } }));
}

function handleError(respond: RespondFn, error: unknown, fallbackCode: string): void {
  if (error instanceof ContactModeError) {
    fail(respond, error.code, error.message);
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  respond(
    false,
    { error: fallbackCode, message },
    errorShape(ErrorCodes.UNAVAILABLE, message, { details: { code: fallbackCode } }),
  );
}

/**
 * Refuse a caller without the owner flag when the write targets the primary operator card (the default when
 * `contactId` is left out). Throws `ContactModeError` for an unknown contact, as the store would.
 */
function refusedOnOperatorCard(
  params: Record<string, unknown>,
  client: GatewayClient | null,
  respond: RespondFn,
): boolean {
  const contactId = resolveModeContactId(optionalString(params, "contactId"));
  if (!isPrimaryOperatorContactId(contactId) || isOwnerOperatorCaller(client)) {
    return false;
  }
  fail(respond, "owner_only", "Only the owner's own connection can change the operator's alert modes");
  return true;
}

/**
 * Derive `setBy` strictly from the authenticated gateway caller (never from wire params, P3-3).
 * In-process agent tools (N-09) call `modes-store.ts` directly with their own verified agent identity.
 */
function deriveModeActorFromClient(client: GatewayClient | null): ModeActor {
  const caller = resolveCallerIdentity(client);
  if (caller.kind === "api-key") {
    return {
      kind: "agent",
      id: caller.caller.contactId,
      label: caller.caller.displayName,
    };
  }
  const appId = appCallerKey(client);
  if (appId) {
    return {
      kind: "agent",
      id: appId,
      label: appResolverName(client) ?? appId,
    };
  }
  return { kind: "operator", label: "You" };
}

export const contactModesHandlers: GatewayRequestHandlers = {
  "contacts.modes.list": async ({ params: raw, respond }) => {
    const params = readParamsObject(raw);
    try {
      const result = listContactModes(optionalString(params, "contactId"));
      respond(true, result);
    } catch (error) {
      handleError(respond, error, "modes_list_failed");
    }
  },

  "contacts.modes.get": async ({ params: raw, respond }) => {
    const params = readParamsObject(raw);
    const modeId = optionalString(params, "modeId");
    try {
      const result = getContactMode(optionalString(params, "contactId"), modeId);
      if (modeId && !result.mode) {
        fail(respond, "mode_not_found", `Mode '${modeId}' not found`);
        return;
      }
      respond(true, result);
    } catch (error) {
      handleError(respond, error, "modes_get_failed");
    }
  },

  "contacts.modes.create": async ({ params: raw, respond, client }) => {
    const params = readParamsObject(raw);
    try {
      if (refusedOnOperatorCard(params, client, respond)) {
        return;
      }
      const result = createContactMode({
        contactId: optionalString(params, "contactId"),
        name: params.name as string,
        routing: params.routing,
        instructions: params.instructions as string | undefined,
      });
      respond(true, result);
    } catch (error) {
      handleError(respond, error, "modes_create_failed");
    }
  },

  "contacts.modes.update": async ({ params: raw, respond, client }) => {
    const params = readParamsObject(raw);
    const modeId = optionalString(params, "modeId");
    if (!modeId) {
      fail(respond, "missing_field", "modeId is required");
      return;
    }
    try {
      if (refusedOnOperatorCard(params, client, respond)) {
        return;
      }
      const result = updateContactMode({
        contactId: optionalString(params, "contactId"),
        modeId,
        ...(params.name !== undefined ? { name: params.name as string } : {}),
        ...(params.routing !== undefined ? { routing: params.routing } : {}),
        ...(params.instructions !== undefined ? { instructions: params.instructions as string } : {}),
      });
      respond(true, result);
    } catch (error) {
      handleError(respond, error, "modes_update_failed");
    }
  },

  "contacts.modes.delete": async ({ params: raw, respond, client }) => {
    const params = readParamsObject(raw);
    const modeId = optionalString(params, "modeId");
    if (!modeId) {
      fail(respond, "missing_field", "modeId is required");
      return;
    }
    try {
      if (refusedOnOperatorCard(params, client, respond)) {
        return;
      }
      const result = deleteContactMode({
        contactId: optionalString(params, "contactId"),
        modeId,
      });
      respond(true, result);
    } catch (error) {
      handleError(respond, error, "modes_delete_failed");
    }
  },

  "contacts.modes.switch": async ({ params: raw, respond, client }) => {
    const params = readParamsObject(raw);
    try {
      if (refusedOnOperatorCard(params, client, respond)) {
        return;
      }
      const result = switchContactMode({
        contactId: optionalString(params, "contactId"),
        modeId: optionalString(params, "modeId"),
        override: params.override as ModeOverrideInput | undefined,
        endsAt: typeof params.endsAt === "string" ? params.endsAt : undefined,
        setBy: deriveModeActorFromClient(client),
      });
      respond(true, result);
    } catch (error) {
      handleError(respond, error, "modes_switch_failed");
    }
  },

  "contacts.modes.end": async ({ params: raw, respond, client }) => {
    const params = readParamsObject(raw);
    try {
      if (refusedOnOperatorCard(params, client, respond)) {
        return;
      }
      const result = endContactMode({
        contactId: optionalString(params, "contactId"),
        setBy: deriveModeActorFromClient(client),
      });
      respond(true, result);
    } catch (error) {
      handleError(respond, error, "modes_end_failed");
    }
  },
};
