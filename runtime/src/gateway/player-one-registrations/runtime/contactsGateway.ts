// Runtime methods for UI-side CRUD on contacts + contact lists.
//
// The agent-side surface (contacts_manage / contact_lists_manage) is
// what the LLM uses; this file exposes the same operations to the UI
// via the runtime RPC layer so the /manage/contacts page can call them
// directly without going through an agent.
//
// Method namespace:
//   contacts.lists.{list,get,getByName,create,update,delete}
//   contacts.{list,get,create,update,delete,findByAddress}
//                                     (`contacts.list` takes `ids`: a page's re-read of the
//                                      contacts a `contacts.changed` event named)
//   contacts.merge                    (one contact into another; `by: operator`)
//   contacts.channels.{add,update,delete,reorder,test}
//   contacts.avatar.{set,remove}      (the operator's own picture of a contact)
//   contacts.operator.get             (the operator's own card, in every project)
//   contacts.operator.timezoneHint.set (the browser's zone, a hint, never the card's)
//
// Permissions: today these are open to any authenticated UI client
// (same trust level as other UI-call methods like operator.setConfig).
// Restrict per workspace/role when multi-tenant lands.

import { checkAgentCardEmoji } from "../../../flowdown/runtime/agent-card-emoji.js";
import { removeContactAvatarByOperator, setContactAvatarByOperator } from "../../../flowdown/runtime/contact-avatar.js";
import {
  addChannel,
  CONTACT_IDS_FILTER_MAX,
  ContactChannelAddressInUseError,
  countContacts,
  createContact,
  createContactList,
  deleteChannel,
  deleteContact,
  deleteContactList,
  findChannelByAddress,
  getChannel,
  getContact,
  getContactList,
  getContactListByName,
  InvalidChannelReorderError,
  isPrimaryOperatorContactId,
  listContactLists,
  listContacts,
  type ListContactsFilter,
  MAIN_LIST_ID,
  mergeContacts,
  OPERATOR_AGENT_NOTES_MAX_BYTES,
  OPERATOR_VERIFIER,
  type OperatorCardNotes,
  OperatorCardFieldRefusal,
  AgentCardFieldRefusal,
  ContactCardProtectedError,
  readOperatorCardNotes,
  reorderChannels,
  SelfRegisteredChannelError,
  updateChannel,
  updateContact,
  updateContactList,
} from "../../../flowdown/runtime/contacts.js";
import {
  ensureOperatorCard,
  listOperatorCardChannelRows,
  getOperatorIdentity,
  readOperatorCardFactsFromStore,
  readOperatorGravatar,
  readOperatorTeamChatDisplay,
} from "../../../flowdown/runtime/operator-card.js";
import type { Contact, ContactKind } from "../../../flowdown/runtime/types.js";
import { listFlowProvidersByManagedBy } from "../../../flowdown/store/provider-registry.js";
import { checkIanaTimeZone } from "../../../infra/iana-time-zone.js";
import { registerOperatorCardFacts } from "../../../infra/operator-card-facts.js";
import { loadOperatorLanguageHint, setOperatorLanguageHint } from "../../../infra/operator-language.js";
import {
  loadOperatorTimeZoneHint,
  readOperatorTimeZoneHint,
  setOperatorTimeZoneHint,
} from "../../../infra/operator-time-zone.js";
import { checkSpeechLanguage } from "../../../infra/speech-language.js";
import { checkTeamChatDisplayMode } from "../../../infra/team-chat-display.js";
import type { PlayerOnePluginApi } from "../../../plugins/types.js";
import { resolveCreationProjectIds } from "../../../projects/store.js";
import { isOwnerOperatorCaller } from "../../server-methods/agent-config-writer.js";
import type { GatewayClient } from "../../server-methods/types.js";
import { runContactChannelTest } from "./contactsChannelTest.js";

// Player One's gateway-method `respond` is (success: boolean, data: object).
// All other registered methods (operator.getConfig, backup.*, etc.) follow
// that pattern; the UI's gw.request unwraps the data object directly.
type Respond = (ok: boolean, data: Record<string, unknown>) => void;
type GatewayMethodHandler = (ctx: {
  params: any;
  respond: Respond;
  client?: GatewayClient | null;
  connection?: any;
}) => Promise<void> | void;

const ok = (respond: Respond, data: Record<string, unknown> = {}) => respond(true, data);
const fail = (respond: Respond, error: string, message: string, extra: Record<string, unknown> = {}) =>
  respond(false, { error, message, ...extra });

/** Whether this patch names another address, account or target for the row (`updateChannel` unverifies on any). */
function changesChannelDestination(
  current: { address: string; account: string | null; targetMetadata?: Record<string, string> | null },
  patch: { address?: string; account?: string | null; targetMetadata?: Record<string, string> | null },
): boolean {
  if (patch.address !== undefined && patch.address !== current.address) {
    return true;
  }
  if (patch.account !== undefined && patch.account !== current.account) {
    return true;
  }
  return (
    patch.targetMetadata !== undefined &&
    JSON.stringify(patch.targetMetadata ?? null) !== JSON.stringify(current.targetMetadata ?? null)
  );
}

export function registerContactsGateway(api: PlayerOnePluginApi): void {
  const register = (
    api as unknown as { registerGatewayMethod: (m: string, h: GatewayMethodHandler) => void }
  ).registerGatewayMethod.bind(api);

  // The operator's own card exists from boot (`operator-card.ts`). Every read of
  // it ensures it again, so a failure here costs nothing but this line.
  try {
    ensureOperatorCard();
  } catch (error) {
    api.logger.warn(`[contacts] operator card could not be ensured at boot: ${(error as Error).message}`);
  }
  // What every agent's turn is told about the operator reads the card through
  // this reader (`infra/operator-card-facts.ts` imports no store), and the
  // browser's remembered time zone hint loads here, once per process.
  // Repeating either on a second registration pass is harmless.
  registerOperatorCardFacts(readOperatorCardFactsFromStore);
  loadOperatorTimeZoneHint();
  loadOperatorLanguageHint();

  // --------------------------- LISTS ---------------------------------

  register("contacts.lists.list", async ({ respond }) => {
    ok(respond, { lists: listContactLists() });
  });

  register("contacts.lists.get", async ({ params, respond }) => {
    const id = stringField(params, "id");
    if (!id) {
      return fail(respond, "missing_field", "id is required");
    }
    const list = getContactList(id);
    if (!list) {
      return fail(respond, "not_found", `Contact list '${id}' not found`);
    }
    ok(respond, { list });
  });

  register("contacts.lists.getByName", async ({ params, respond }) => {
    const name = stringField(params, "name");
    if (!name) {
      return fail(respond, "missing_field", "name is required");
    }
    const list = getContactListByName(name);
    if (!list) {
      return fail(respond, "not_found", `No list named '${name}'`);
    }
    ok(respond, { list });
  });

  register("contacts.lists.create", async ({ params, respond }) => {
    const name = stringField(params, "name");
    if (!name) {
      return fail(respond, "missing_field", "name is required");
    }
    try {
      const list = createContactList({
        id: stringField(params, "id") || undefined,
        name,
        description: stringField(params, "description") || null,
        projectIds: resolveCreationProjectIds({
          projectId: params?.projectId,
          projectIds: Array.isArray(params?.projectIds) ? params.projectIds : undefined,
        }),
      });
      ok(respond, { list });
    } catch (e) {
      fail(respond, "create_failed", (e as Error).message);
    }
  });

  register("contacts.lists.update", async ({ params, respond }) => {
    const id = stringField(params, "id");
    if (!id) {
      return fail(respond, "missing_field", "id is required");
    }
    try {
      const patch: Parameters<typeof updateContactList>[1] = {};
      if (typeof params?.name === "string") {
        patch.name = params.name;
      }
      if (params?.description !== undefined) {
        patch.description = typeof params.description === "string" ? params.description : null;
      }
      const list = updateContactList(id, patch);
      if (!list) {
        return fail(respond, "not_found", `Contact list '${id}' not found`);
      }
      ok(respond, { list });
    } catch (e) {
      fail(respond, "update_failed", (e as Error).message);
    }
  });

  register("contacts.lists.delete", async ({ params, respond }) => {
    const id = stringField(params, "id");
    if (!id) {
      return fail(respond, "missing_field", "id is required");
    }
    try {
      const removed = deleteContactList(id);
      if (!removed) {
        return fail(respond, "not_found", `Contact list '${id}' not found`);
      }
      ok(respond, { deletedId: id });
    } catch (e) {
      fail(respond, "delete_failed", (e as Error).message);
    }
  });

  // --------------------------- CONTACTS ------------------------------

  register("contacts.list", async ({ params, respond }) => {
    const listId = stringField(params, "listId") || MAIN_LIST_ID;
    const kindRaw = stringField(params, "kind");
    const kind =
      kindRaw === "operator" || kindRaw === "team" || kindRaw === "customer" || kindRaw === "external"
        ? (kindRaw as ContactKind)
        : undefined;
    const query = stringField(params, "query") || undefined;
    const limit = typeof params?.limit === "number" ? params.limit : 200;
    const offset = typeof params?.offset === "number" ? params.offset : 0;
    const tags = Array.isArray(params?.tags)
      ? (params.tags as unknown[]).filter((t): t is string => typeof t === "string")
      : undefined;
    const channel = stringField(params, "channel") || undefined;
    // Just these contacts, under the same filters: how a page reads again the
    // ids `contacts.changed` named. Bounded like a page.
    const ids = Array.isArray(params?.ids)
      ? (params.ids as unknown[])
          .filter((id): id is string => typeof id === "string" && id.trim() !== "")
          .slice(0, CONTACT_IDS_FILTER_MAX)
      : undefined;
    const filter: ListContactsFilter = {
      listId,
      kind,
      query,
      tags,
      limit,
      offset,
      isAgent: typeof params?.isAgent === "boolean" ? params.isAgent : undefined,
      channel,
      // A prefix without a channel would be a filter nobody can read: dropped.
      channelAddressPrefix: channel ? stringField(params, "channelAddressPrefix") || undefined : undefined,
      verified: typeof params?.verified === "boolean" ? params.verified : undefined,
      ...(ids ? { ids } : {}),
      sort: params?.sort === "updated" || params?.sort === "lastSeen" ? params.sort : "name",
    };
    // `total` is over the same predicate, so one call answers a page and how
    // many pages there are. With `tags` it is an upper bound (`countContacts`).
    ok(respond, { contacts: listContacts(filter), total: countContacts(filter) });
  });

  register("contacts.get", async ({ params, respond }) => {
    const id = stringField(params, "id");
    if (!id) {
      return fail(respond, "missing_field", "id is required");
    }
    const contact = getContact(id);
    if (!contact) {
      return fail(respond, "not_found", `Contact '${id}' not found`);
    }
    ok(respond, { contact: withOperatorCardNotes(contact) });
  });

  register("contacts.create", async ({ params, respond }) => {
    const displayName = stringField(params, "displayName");
    const kind = stringField(params, "kind") as ContactKind;
    const listId = stringField(params, "listId") || MAIN_LIST_ID;
    if (!displayName) {
      return fail(respond, "missing_field", "displayName is required");
    }
    if (!kind || !["operator", "team", "customer", "external"].includes(kind)) {
      return fail(respond, "invalid_kind", "kind must be operator|team|customer|external");
    }
    if (!getContactList(listId)) {
      return fail(respond, "not_found", `Contact list '${listId}' not found`);
    }
    try {
      const tags = Array.isArray(params?.tags)
        ? (params.tags as unknown[]).filter((t): t is string => typeof t === "string")
        : [];
      const contact = createContact({
        id: stringField(params, "id") || undefined,
        listId,
        displayName,
        kind,
        isPrimary: params?.isPrimary === true,
        ...(typeof params?.description === "string" ? { description: params.description } : {}),
        metadata: isPlainObject(params?.metadata) ? params.metadata : null,
        tags,
      });
      ok(respond, { contact });
    } catch (e) {
      fail(respond, "create_failed", (e as Error).message);
    }
  });

  register("contacts.update", async ({ params, respond }) => {
    const id = stringField(params, "id");
    if (!id) {
      return fail(respond, "missing_field", "id is required");
    }
    try {
      const patch: Parameters<typeof updateContact>[1] = {};
      if (typeof params?.displayName === "string") {
        patch.displayName = params.displayName;
      }
      if (typeof params?.kind === "string") {
        patch.kind = params.kind as ContactKind;
      }
      if (typeof params?.isPrimary === "boolean") {
        patch.isPrimary = params.isPrimary;
      }
      // Agent or person, as the operator corrects it on the Contacts page.
      if (typeof params?.isAgent === "boolean") {
        patch.isAgent = params.isAgent;
      }
      if (typeof params?.listId === "string") {
        patch.listId = params.listId;
      }
      if (typeof params?.description === "string" || params?.description === null) {
        patch.description = params.description;
      }
      // An agent card's emoji: one emoji, or null or empty to clear it,
      // checked strictly before anything is written (`AgentCardFieldRefusal`).
      if (typeof params?.emoji === "string" || params?.emoji === null) {
        patch.emoji = params.emoji;
      } else if (params?.emoji !== undefined) {
        // Not text at all (a number, an object): the same refusal a wrong emoji gets.
        const check = checkAgentCardEmoji(params.emoji);
        if (!check.ok) {
          return fail(respond, check.code, check.message);
        }
      }
      if (Array.isArray(params?.tags)) {
        patch.tags = (params.tags as unknown[]).filter((t): t is string => typeof t === "string");
      }
      if (params?.metadata !== undefined) {
        patch.metadata = isPlainObject(params.metadata) ? params.metadata : null;
      }
      // The operator card's own fields: refused on any other contact, and
      // checked strictly before anything is written (`OperatorCardFieldRefusal`).
      if (typeof params?.agentNotes === "string" || params?.agentNotes === null) {
        patch.agentNotes = params.agentNotes;
      }
      if (typeof params?.agentNotesRevision === "string") {
        patch.agentNotesRevision = params.agentNotesRevision;
      }
      if (params?.timezone === null || typeof params?.timezone === "string") {
        patch.timezone = params.timezone;
      } else if (params?.timezone !== undefined) {
        // Not a name at all (a number, an object): the same refusal a wrong name gets.
        const check = checkIanaTimeZone(params.timezone);
        if (!check.ok) {
          return fail(respond, check.code, check.message, {
            expected: check.expected,
            suggestions: check.suggestions,
          });
        }
      }
      if (params?.language === null || typeof params?.language === "string") {
        patch.language = params.language;
      } else if (params?.language !== undefined) {
        // Not a code at all (a number, an object): the same refusal a wrong code gets.
        const check = checkSpeechLanguage(params.language);
        if (!check.ok) {
          return fail(respond, check.code, check.message, {
            expected: check.expected,
            suggestions: check.suggestions,
          });
        }
      }
      if (params?.teamChatDisplay === null || typeof params?.teamChatDisplay === "string") {
        patch.teamChatDisplay = params.teamChatDisplay;
      } else if (params?.teamChatDisplay !== undefined) {
        // Not a word at all (a number, an object): the same refusal a wrong word gets.
        const check = checkTeamChatDisplayMode(params.teamChatDisplay);
        if (!check.ok) {
          return fail(respond, check.code, check.message, { expected: check.expected });
        }
      }
      if (typeof params?.gravatar === "boolean" || params?.gravatar === null) {
        patch.gravatar = params.gravatar;
      } else if (params?.gravatar !== undefined) {
        return fail(respond, "invalid_params", "gravatar is true or false.");
      }
      const contact = updateContact(id, patch);
      if (!contact) {
        return fail(respond, "not_found", `Contact '${id}' not found`);
      }
      ok(respond, { contact: withOperatorCardNotes(contact) });
    } catch (e) {
      if (e instanceof ContactCardProtectedError) {
        return fail(respond, e.code, e.message);
      }
      if (e instanceof OperatorCardFieldRefusal) {
        return fail(respond, e.code, e.message, e.details);
      }
      if (e instanceof AgentCardFieldRefusal) {
        return fail(respond, e.code, e.message);
      }
      fail(respond, "update_failed", (e as Error).message);
    }
  });

  register("contacts.delete", async ({ params, respond }) => {
    const id = stringField(params, "id");
    if (!id) {
      return fail(respond, "missing_field", "id is required");
    }
    let removed: boolean;
    try {
      removed = deleteContact(id);
    } catch (e) {
      if (e instanceof ContactCardProtectedError) {
        return fail(respond, e.code, e.message);
      }
      throw e;
    }
    if (!removed) {
      return fail(respond, "not_found", `Contact '${id}' not found`);
    }
    ok(respond, { deletedId: id });
  });

  // Merge one contact into another (`mergeContacts`): the same person seen
  // through two channels. Recorded as the operator's, never from a parameter.
  register("contacts.merge", async ({ params, respond }) => {
    const from = stringField(params, "from");
    const into = stringField(params, "into");
    if (!from || !into) {
      return fail(respond, "missing_field", "from and into are required");
    }
    const result = await mergeContacts({ from, into, by: OPERATOR_VERIFIER });
    if (!result.ok) {
      return fail(respond, result.error, result.message);
    }
    ok(respond, {
      contact: result.contact,
      movedChannels: result.movedChannels,
      droppedChannels: result.droppedChannels,
    });
  });

  register("contacts.findByAddress", async ({ params, respond }) => {
    const channel = stringField(params, "channel");
    const address = stringField(params, "address");
    if (!channel || !address) {
      return fail(respond, "missing_field", "channel + address are required");
    }
    const listId = stringField(params, "listId") || undefined;
    const account = stringField(params, "account") || null;
    const hit = findChannelByAddress({ channel, address, account, listId });
    ok(respond, { contact: hit?.contact ?? null, channel: hit?.channel ?? null });
  });

  // Reciprocal of the provider's contactChannelIdHint: given an
  // address the operator is about to add as a contact_channel, return
  // any matching channel-message provider (so the UI can suggest
  // setting `account` to the provider's accountId without making the
  // operator type it). Hint only — never auto-writes; the form
  // surfaces a suggestion the operator can accept or skip.
  register("contacts.findProviderForAddress", async ({ params, respond }) => {
    const channel = stringField(params, "channel");
    const address = stringField(params, "address");
    if (!channel || !address) {
      return fail(respond, "missing_field", "channel + address are required");
    }
    const lower = address.toLowerCase();
    const matches = listFlowProvidersByManagedBy("channel-adapter")
      .filter((p) => {
        const m = p.manifest as Record<string, unknown> | undefined;
        if (!m || m.channel !== channel) {
          return false;
        }
        const md = isPlainObject(m.metadata) ? m.metadata : null;
        if (!md) {
          return false;
        }
        // Top-level address (preferred) or inbound.imap.user fallback —
        // mirrors extractPrimaryAddress in flowdown/ingress/channel-provider-reconciler.ts.
        const top = typeof md.address === "string" ? md.address.toLowerCase() : null;
        if (top === lower) {
          return true;
        }
        const inbound = isPlainObject(md.inbound) ? md.inbound : null;
        const imap = inbound && isPlainObject(inbound.imap) ? inbound.imap : null;
        const user = imap && typeof imap.user === "string" ? imap.user.toLowerCase() : null;
        return user === lower;
      })
      .map((p) => {
        const m = p.manifest;
        return {
          providerId: p.id,
          providerName: p.name,
          accountId: typeof m.accountId === "string" ? m.accountId : null,
          state: p.state,
        };
      });
    ok(respond, { providers: matches });
  });

  // --------------------------- CHANNELS ------------------------------

  register("contacts.channels.add", async ({ params, respond, client }) => {
    const contactId = stringField(params, "contactId");
    const channel = stringField(params, "channel");
    const address = stringField(params, "address");
    if (!contactId || !channel || !address) {
      return fail(respond, "missing_field", "contactId + channel + address are required");
    }
    if (!getContact(contactId)) {
      return fail(respond, "not_found", `Contact '${contactId}' not found`);
    }
    // The owner flag, as for unverifying or removing one: a verified row on the operator's card is where the
    // operator's alerts go.
    if (params?.verified === true && isPrimaryOperatorContactId(contactId) && !isOwnerOperatorCaller(client)) {
      return fail(
        respond,
        "operator_only",
        "Only the operator's own session can add a verified channel to the primary operator card",
      );
    }
    try {
      const ch = addChannel({
        contactId,
        channel,
        account: stringField(params, "account") || null,
        address,
        label: stringField(params, "label") || null,
        ...(isPlainObject(params?.targetMetadata) ? { targetMetadata: stringRecord(params.targetMetadata) } : {}),
        verified: params?.verified === true,
        // The Contacts page is the operator's own surface.
        verifiedBy: OPERATOR_VERIFIER,
        notifyVia: stringField(params, "notifyVia") || null,
      });
      ok(respond, { channel: ch });
    } catch (e) {
      if (e instanceof ContactCardProtectedError || e instanceof SelfRegisteredChannelError) {
        return fail(respond, e.code, e.message);
      }
      if (e instanceof ContactChannelAddressInUseError) {
        return fail(respond, "address_in_use", e.message, { existingContactId: e.existingContactId });
      }
      fail(respond, "add_failed", (e as Error).message);
    }
  });

  register("contacts.channels.update", async ({ params, respond, client }) => {
    const id = stringField(params, "id");
    if (!id) {
      return fail(respond, "missing_field", "id is required");
    }
    const patch: Parameters<typeof updateChannel>[1] = {};
    if (typeof params?.account === "string") {
      patch.account = params.account;
    }
    if (params?.account === null) {
      patch.account = null;
    }
    if (typeof params?.address === "string") {
      patch.address = params.address;
    }
    if (typeof params?.label === "string") {
      patch.label = params.label;
    }
    if (params?.label === null) {
      patch.label = null;
    }
    if (params?.targetMetadata === null) {
      patch.targetMetadata = null;
    } else if (isPlainObject(params?.targetMetadata)) {
      patch.targetMetadata = stringRecord(params.targetMetadata);
    }
    // Moving an operator-verified row on the operator's card to another destination unverifies it, as `verified:
    // false` does, so it answers to the same owner flag. A label-only edit does not.
    const existing = getChannel(id);
    if (
      existing &&
      isPrimaryOperatorContactId(existing.contactId) &&
      existing.verified === true &&
      existing.verifiedBy === OPERATOR_VERIFIER &&
      changesChannelDestination(existing, patch) &&
      !isOwnerOperatorCaller(client)
    ) {
      return fail(
        respond,
        "operator_only",
        "Only the owner's own connection can move a verified channel on the operator's card",
      );
    }
    if (typeof params?.verified === "boolean") {
      const current = existing;
      if (current && isPrimaryOperatorContactId(current.contactId)) {
        // The owner flag (`isOwnerOperatorCaller`), not just a person's connection: a write-only device or an app no
        // owner minted never unverifies the operator's own alert rows.
        if (!isOwnerOperatorCaller(client)) {
          return fail(
            respond,
            "operator_only",
            "Only the operator's own session can change verification on the primary operator card",
          );
        }
        if (params.verified === true && current.verified === true && current.verifiedBy === null) {
          patch.promoteLegacyOperatorVerification = true;
        }
      }
      patch.verified = params.verified;
      // Recorded when the bit changes (`updateChannel`), or when the operator's
      // own session explicitly promotes a legacy `verified: 1, verifiedBy: null`
      // row on the primary operator card.
      patch.verifiedBy = OPERATOR_VERIFIER;
    }
    if (params?.notifyVia === null) {
      patch.notifyVia = null;
    }
    if (typeof params?.notifyVia === "string") {
      patch.notifyVia = params.notifyVia;
    }
    try {
      const ch = updateChannel(id, patch);
      if (!ch) {
        return fail(respond, "not_found", `Channel row '${id}' not found`);
      }
      ok(respond, { channel: ch });
    } catch (e) {
      if (e instanceof ContactCardProtectedError || e instanceof SelfRegisteredChannelError) {
        return fail(respond, e.code, e.message);
      }
      if (e instanceof ContactChannelAddressInUseError) {
        return fail(respond, "address_in_use", e.message, { existingContactId: e.existingContactId });
      }
      fail(respond, "update_failed", (e as Error).message);
    }
  });

  register("contacts.channels.delete", async ({ params, respond, client }) => {
    const id = stringField(params, "id");
    if (!id) {
      return fail(respond, "missing_field", "id is required");
    }
    // An operator-verified row on the operator's own card is where the operator's alerts go: only the owner's own
    // connection removes it.
    const current = getChannel(id);
    if (
      current &&
      isPrimaryOperatorContactId(current.contactId) &&
      current.verified === true &&
      current.verifiedBy === OPERATOR_VERIFIER &&
      !isOwnerOperatorCaller(client)
    ) {
      return fail(
        respond,
        "operator_only",
        "Only the owner's own connection can remove a verified channel from the operator's card",
      );
    }
    let removed: boolean;
    try {
      removed = deleteChannel(id);
    } catch (e) {
      if (e instanceof ContactCardProtectedError || e instanceof SelfRegisteredChannelError) {
        return fail(respond, e.code, e.message);
      }
      throw e;
    }
    if (!removed) {
      return fail(respond, "not_found", `Channel row '${id}' not found`);
    }
    ok(respond, { deletedId: id });
  });

  register("contacts.channels.reorder", async ({ params, respond, client }) => {
    const contactId = stringField(params, "contactId");
    if (!contactId) {
      return fail(respond, "missing_field", "contactId is required");
    }
    if (!Array.isArray(params?.orderedRowIds)) {
      return fail(respond, "missing_field", "orderedRowIds array is required");
    }
    // The operator card's order is which alert channel is tried first: only the owner's own connection changes it.
    // Judged on the live contact, as `reorderChannels` resolves it.
    const target = getContact(contactId);
    if (target && isPrimaryOperatorContactId(target.id) && !isOwnerOperatorCaller(client)) {
      return fail(respond, "owner_only", "Only the owner's own connection can reorder the operator's channels");
    }
    try {
      const channels = reorderChannels(contactId, params.orderedRowIds);
      if (!channels) {
        return fail(respond, "not_found", `Contact '${contactId}' not found`);
      }
      ok(respond, { contactId, channels });
    } catch (e) {
      if (e instanceof InvalidChannelReorderError) {
        return fail(respond, e.code, e.message);
      }
      fail(respond, "reorder_failed", (e as Error).message);
    }
  });

  // Send a test notification to one saved contact channel row or self-registered channel.
  register("contacts.channels.test", async ({ params, respond, client }) => {
    try {
      const outcome = await runContactChannelTest({ params, client });
      if (outcome.kind === "rpc_error") {
        return fail(respond, outcome.error, outcome.message);
      }
      ok(respond, outcome.response);
    } catch (e) {
      fail(respond, "test_failed", e instanceof Error ? e.message : String(e));
    }
  });

  // --------------------------- PICTURE -------------------------------
  //
  // The operator's own picture of a contact (`flowdown/runtime/contact-avatar.ts`).
  // Operator-only by construction: an agent reaches contacts through
  // `contacts_manage`, which has no picture action.

  register("contacts.avatar.set", async ({ params, respond }) => {
    const id = stringField(params, "id");
    const image = typeof params?.image === "string" ? params.image : "";
    if (!id || !image) {
      return fail(respond, "missing_field", "id + image are required");
    }
    const result = await setContactAvatarByOperator({ contactId: id, image });
    if (!result.ok) {
      return fail(respond, result.error, result.message);
    }
    ok(respond, { contact: result.contact });
  });

  register("contacts.avatar.remove", async ({ params, respond }) => {
    const id = stringField(params, "id");
    if (!id) {
      return fail(respond, "missing_field", "id is required");
    }
    const result = await removeContactAvatarByOperator(id);
    if (!result.ok) {
      return fail(respond, result.error, result.message);
    }
    ok(respond, { contact: result.contact });
  });

  // The operator's own card (`flowdown/runtime/operator-card.ts`), whatever
  // project the page is scoped to: contacts are scoped by their LIST, and the
  // card belongs to every project, so it is read by itself rather than through
  // the main list's scope. Ensured on the read, so it is never absent.
  register("contacts.operator.get", async ({ respond }) => {
    // `identity` is the shape every reader of "who the operator is" takes
    // (`getOperatorIdentity`); `contact` is the card itself, for its editor.
    // `timezoneHint` is the browser's zone as last reported: shown beside the
    // card's own, never the card's. `agentNotesMaxBytes` is the notes' cap, so
    // the editor never restates it. `teamChatDisplay` is how the operator's
    // chats draw messages between agents, the default filled in: kept out of
    // `identity`, which other instances are told, because it is a preference
    // of this operator's screen and no part of who they are.
    const timezoneHint = readOperatorTimeZoneHint();
    ok(respond, {
      contact: withOperatorCardNotes(ensureOperatorCard()),
      cardChannels: listOperatorCardChannelRows(),
      identity: getOperatorIdentity(),
      teamChatDisplay: readOperatorTeamChatDisplay(),
      // Whether the app may fetch the operator's Gravatar; off by default
      // (A-1125-41). Beside `identity`, like the display mode: a setting of
      // this operator's screen, never told to other instances.
      gravatar: readOperatorGravatar(),
      ...(timezoneHint ? { timezoneHint } : {}),
      agentNotesMaxBytes: OPERATOR_AGENT_NOTES_MAX_BYTES,
    });
  });

  // The browser's time zone (`Intl.DateTimeFormat().resolvedOptions().timeZone`),
  // sent once by the UI on connect. A HINT: remembered by the gateway
  // (`infra/operator-time-zone.ts`) and used for agents only while the card
  // has no zone of its own; never written to the card. Strict like every
  // other write, so a refusal stores nothing.
  register("contacts.operator.timezoneHint.set", async ({ params, respond }) => {
    const check = setOperatorTimeZoneHint(params?.timezone);
    if (!check.ok) {
      return fail(respond, check.code, check.message, {
        expected: check.expected,
        suggestions: check.suggestions,
      });
    }
    ok(respond, { timezoneHint: check.timeZone });
  });

  // The browser's language (`navigator.language`), sent once by the UI on
  // connect. A HINT, like the zone: remembered by the gateway
  // (`infra/operator-language.ts`) and used to transcribe the operator's voice
  // notes only while the card has no language of its own; never written to the
  // card. Strict, so a refusal stores nothing.
  register("contacts.operator.languageHint.set", async ({ params, respond }) => {
    const check = setOperatorLanguageHint(params?.language);
    if (!check.ok) {
      return fail(respond, check.code, check.message, {
        expected: check.expected,
        suggestions: check.suggestions,
      });
    }
    ok(respond, { languageHint: check.language });
  });
}

/**
 * The operator card as its own editor reads it: with the notes for agents and
 * their revision, which no ordinary contact read carries. Any other contact
 * is returned as it is. For the card's single reads and its update only; a
 * list never carries the notes.
 */
function withOperatorCardNotes(contact: Contact): Contact & Partial<OperatorCardNotes> {
  if (!contact.operatorCard) {
    return contact;
  }
  const notes = readOperatorCardNotes(contact.id);
  if (!notes) {
    return contact;
  }
  return {
    ...contact,
    ...(notes.agentNotes ? { agentNotes: notes.agentNotes } : {}),
    agentNotesRevision: notes.agentNotesRevision,
  };
}

function stringField(params: any, key: string): string {
  const v = params?.[key];
  return typeof v === "string" ? v.trim() : "";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function stringRecord(obj: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string" && v.trim()) {
      out[k] = v;
    }
  }
  return out;
}
