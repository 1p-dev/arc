import {
  CATALOGUE_ID,
  CATALOGUE_VERSION,
  LIMITS,
  validateCardStructure,
  validateDataModel,
} from "../canon/a2ui-chat-catalogue.mjs";
import commonTypes from "../canon/a2ui/common_types.json" with { type: "json" };
import serverToClient from "../canon/a2ui/server_to_client.json" with { type: "json" };
import { getSessionProjectId } from "../projects/store.js";
import { getVaultService } from "../vault/runtime.js";
import { ttlForAgent } from "../vault/secret-transport.js";
import { saveUserPromptVaultCredential } from "../vault/user-prompt-vault.js";
import { playerOneCatalogueSchema } from "./catalogue-schema.js";
import { cardFilesWorkspace } from "./file-chips-workspace.js";
import { installUiCards, type UiCardsRuntime } from "./index.js";
import { chatRefusingSecrets } from "./secret-chats.js";
import { getCardVaultTickets } from "./vault-tickets.js";

/**
 * The boot call (private-repo/1p/plans/ui-cards/, seams S1 to S6 wired together): the
 * catalogue's validator, data model rules and limits, the vendored A2UI
 * v0.9.1 schemas, and the project a chat is filed under. Called once from
 * `installPlayerOneRegistrations`, after the migrations (among them the one that
 * froze the cards shown before recipes, DECISIONS 60) and before the first
 * run. Everything the install needs is named here and nowhere else, so the
 * one-owner sweep has one call to read. Agents start from a2ui recipes
 * (`ui-cards/recipes`), which `ui_show` and the prompt section read
 * themselves.
 */
export function installUiCardsAtBoot(): UiCardsRuntime {
  return installUiCards({
    validate: validateCardStructure,
    validateDataModel,
    limits: LIMITS,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    schemas: { serverToClient, commonTypes, catalog: playerOneCatalogueSchema(serverToClient) },
    resolveProjectId: (sessionKey) => getSessionProjectId(sessionKey),
    // The vault field (lane vault-field): the process's ticket store, a ticket
    // living as long as an in-memory secret for the card's agent, and the
    // hardened capture save as the one way into the vault.
    vault: {
      tickets: getCardVaultTickets(),
      ticketTtlMs: (card) => ttlForAgent(card.ownerAgentId),
      save: saveUserPromptVaultCredential,
      service: getVaultService,
      // No secret in a hosted A2A chat or a jailed agent's chat (operator ruling, 2026-10-20).
      closedChat: chatRefusingSecrets,
    },
    // A list of files offers paths in the workspace the agent's file tools default to, which the chat opens them in.
    filesWorkspace: (card) => cardFilesWorkspace(card),
  });
}
