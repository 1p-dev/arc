/**
 * Per-row and self-registered channel test delivery for `contacts.channels.test`
 * (notifications plan Step 2 / N-11).
 *
 * Security boundary: strictly gated to `isOperatorCaller(client)` (and refusing
 * API-key callers) so agents, tools, and untrusted apps cannot send test pings
 * to unverified addresses or third-party contacts.
 */

import {
  getChannel,
  getContact,
  isPrimaryOperatorContactId,
  listContactCardChannelRows,
} from "../../../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../../../flowdown/runtime/operator-card.js";
import type { Contact } from "../../../flowdown/runtime/types.js";
import {
  buildNotificationTags,
  canNotificationChannelDeliverNow,
  contactRowToNotificationTarget,
  isSelfRegisteredCardRowId,
  normalizeNotificationChannelId,
  parseSelfRegisteredCardRowId,
  PHONE_NOTIFICATION_CHANNEL_ID,
  readNotificationChannelDeclaration,
  routeNotification,
  WEB_UI_NOTIFICATION_CHANNEL_ID,
  type ContactChannelCardRow,
  type NotificationRecipientRole,
} from "../../../notifications/index.js";
import { isOperatorCaller } from "../../server-methods/agent-config-writer.js";
import type { GatewayClient } from "../../server-methods/types.js";

export type ContactChannelTestResponse = {
  readonly ok: boolean;
  readonly channel: string;
  readonly rowId?: string;
  readonly error?: string;
  readonly availabilityReason?: string;
};

export type ContactChannelTestOutcome =
  | { readonly kind: "ok"; readonly response: ContactChannelTestResponse }
  | { readonly kind: "rpc_error"; readonly error: string; readonly message: string };

function readTrimmedString(params: unknown, key: string): string | undefined {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return undefined;
  }
  const value = (params as Record<string, unknown>)[key];
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function recipientRoleForContact(contact: Pick<Contact, "kind">): NotificationRecipientRole {
  if (contact.kind === "operator") {
    return "operator";
  }
  if (contact.kind === "team") {
    return "teammate";
  }
  return "external";
}

function isAllowedBareSelfRegisteredChannel(channelId: string): boolean {
  const declaration = readNotificationChannelDeclaration(channelId);
  if (declaration) {
    return declaration.addressing.kind === "self-registered";
  }
  return channelId === WEB_UI_NOTIFICATION_CHANNEL_ID || channelId === PHONE_NOTIFICATION_CHANNEL_ID;
}

export async function runContactChannelTest(args: {
  readonly params: unknown;
  readonly client?: GatewayClient | null;
}): Promise<ContactChannelTestOutcome> {
  // Security boundary: only the operator's own session may send test pings
  // (including to unverified operator rows and non-operator contact rows).
  if (!isOperatorCaller(args.client) || Boolean(args.client?.internal?.apiKeyCaller)) {
    return {
      kind: "rpc_error",
      error: "operator_only",
      message: "Only the operator's own session can send channel test notifications",
    };
  }

  const contactIdParam = readTrimmedString(args.params, "contactId");
  const rowIdParam = readTrimmedString(args.params, "rowId");
  const rawChannelParam = readTrimmedString(args.params, "channel");
  const channelParam = rawChannelParam ? normalizeNotificationChannelId(rawChannelParam) : undefined;

  if (!rowIdParam && !channelParam) {
    return {
      kind: "rpc_error",
      error: "missing_field",
      message: "rowId or channel is required",
    };
  }

  let contact: Contact;
  let channelId: string;
  let responseRowId: string | undefined;
  let routeRef: string;
  let cardRowsOverride: ContactChannelCardRow[] | undefined;

  if (rowIdParam) {
    if (isSelfRegisteredCardRowId(rowIdParam)) {
      const parsedSelfChannel = parseSelfRegisteredCardRowId(rowIdParam);
      if (!parsedSelfChannel) {
        return { kind: "rpc_error", error: "not_found", message: `Channel row '${rowIdParam}' not found` };
      }
      if (channelParam && channelParam !== parsedSelfChannel) {
        return { kind: "rpc_error", error: "invalid_params", message: "channel does not match rowId" };
      }
      if (contactIdParam) {
        const found = getContact(contactIdParam);
        if (!found || !isPrimaryOperatorContactId(found.id)) {
          return {
            kind: "rpc_error",
            error: "not_found",
            message: `Self-registered row '${rowIdParam}' not found for contact '${contactIdParam}'`,
          };
        }
        contact = found;
      } else {
        contact = ensureOperatorCard();
      }
      const declaration = readNotificationChannelDeclaration(parsedSelfChannel);
      if (declaration && declaration.addressing.kind !== "self-registered") {
        return {
          kind: "rpc_error",
          error: "invalid_params",
          message: `Channel '${parsedSelfChannel}' is not self-registered`,
        };
      }
      if (declaration && !declaration.testable) {
        return {
          kind: "ok",
          response: { ok: false, channel: parsedSelfChannel, rowId: rowIdParam, error: "not_testable" },
        };
      }
      channelId = parsedSelfChannel;
      responseRowId = rowIdParam;
      routeRef = parsedSelfChannel;
    } else {
      const persisted = getChannel(rowIdParam);
      if (!persisted) {
        return { kind: "rpc_error", error: "not_found", message: `Channel row '${rowIdParam}' not found` };
      }
      if (contactIdParam) {
        const requestedContact = getContact(contactIdParam);
        if (!requestedContact || requestedContact.id !== persisted.contactId) {
          return {
            kind: "rpc_error",
            error: "not_found",
            message: `Channel row '${rowIdParam}' not found for contact '${contactIdParam}'`,
          };
        }
        contact = requestedContact;
      } else {
        const owner = getContact(persisted.contactId);
        if (!owner) {
          return { kind: "rpc_error", error: "not_found", message: `Contact '${persisted.contactId}' not found` };
        }
        contact = owner;
      }

      const normalizedRowChannel = normalizeNotificationChannelId(persisted.channel);
      if (channelParam && channelParam !== normalizedRowChannel) {
        return { kind: "rpc_error", error: "invalid_params", message: "channel does not match rowId" };
      }
      const declaration = readNotificationChannelDeclaration(normalizedRowChannel);
      if (declaration && !declaration.testable) {
        return {
          kind: "ok",
          response: { ok: false, channel: normalizedRowChannel, rowId: persisted.id, error: "not_testable" },
        };
      }
      const cardRow = listContactCardChannelRows(contact.id).find((row) => row.id === persisted.id);
      if (!cardRow) {
        return { kind: "rpc_error", error: "not_found", message: `Channel row '${rowIdParam}' not found` };
      }
      if (!cardRow.selfRegistered && cardRow.account && declaration) {
        const accountAvailability = canNotificationChannelDeliverNow(normalizedRowChannel, {
          recipientId: contact.id,
          accountId: cardRow.account,
          target: contactRowToNotificationTarget(cardRow, declaration),
        });
        if (!accountAvailability.ok) {
          return {
            kind: "ok",
            response: {
              ok: false,
              channel: normalizedRowChannel,
              rowId: persisted.id,
              error: accountAvailability.reason,
              availabilityReason: accountAvailability.reason,
            },
          };
        }
      }
      channelId = normalizedRowChannel;
      responseRowId = persisted.id;
      routeRef = cardRow.selfRegistered ? normalizedRowChannel : `row:${cardRow.id}`;
      // Passing the resolved cardRow directly lets the operator test an unverified
      // saved row on the operator card without weakening default route filtering.
      cardRowsOverride = [cardRow];
    }
  } else {
    const requestedChannel = channelParam!;
    if (!isAllowedBareSelfRegisteredChannel(requestedChannel)) {
      return {
        kind: "rpc_error",
        error: "invalid_params",
        message: "rowId is required to test configured channels; channel alone is only for self-registered channels",
      };
    }
    if (contactIdParam) {
      const found = getContact(contactIdParam);
      if (!found) {
        return { kind: "rpc_error", error: "not_found", message: `Contact '${contactIdParam}' not found` };
      }
      if (!isPrimaryOperatorContactId(found.id)) {
        return {
          kind: "rpc_error",
          error: "invalid_params",
          message: "Self-registered channels can only be tested on the primary operator contact",
        };
      }
      contact = found;
    } else {
      contact = ensureOperatorCard();
    }
    const declaration = readNotificationChannelDeclaration(requestedChannel);
    if (declaration && !declaration.testable) {
      return {
        kind: "ok",
        response: { ok: false, channel: requestedChannel, error: "not_testable" },
      };
    }
    channelId = requestedChannel;
    routeRef = requestedChannel;
  }

  const ts = new Date().toISOString();
  const routeResult = await routeNotification(
    {
      kind: "test",
      tags: buildNotificationTags({
        sourceKind: "system",
        kind: "test",
        recipientRole: recipientRoleForContact(contact),
        channels: [channelId],
      }),
      senderName: "Arc",
      text: `Test notification from Arc at ${ts}`,
      expectReply: false,
    },
    "low",
    contact.id,
    {
      ...(cardRowsOverride ? { cardRows: cardRowsOverride } : {}),
      ruleOverride: { channels: [routeRef], strategy: "all-at-once" },
      strictAvailability: true,
    },
  );

  const step = routeResult.plan.steps[0];
  const delivered = routeResult.notifiedChannels.includes(channelId) && routeResult.failedChannels.length === 0;
  if (delivered) {
    return {
      kind: "ok",
      response: {
        ok: true,
        channel: channelId,
        ...(responseRowId ? { rowId: responseRowId } : {}),
      },
    };
  }

  const availabilityReason = step && !step.available ? step.unavailableReason : undefined;
  const error = routeResult.failedChannels[0]?.error ?? availabilityReason ?? "send_failed";
  return {
    kind: "ok",
    response: {
      ok: false,
      channel: channelId,
      ...(responseRowId ? { rowId: responseRowId } : {}),
      error,
      ...(availabilityReason ? { availabilityReason } : {}),
    },
  };
}
