import {
  CATALOGUE_ID,
  CATALOGUE_VERSION,
  LIMITS,
  validateCardStructure,
  validateDataModel,
} from "../canon/a2ui-chat-catalogue.mjs";
import { easyCatalogueSchema } from "./catalogue-schema.js";
import commonTypes from "../canon/a2ui/common_types.json" with { type: "json" };
import serverToClient from "../canon/a2ui/server_to_client.json" with { type: "json" };
import { registerQuickListTemplateSource } from "../agents/prompt/ui-cards-section.js";
import { getSessionProjectId } from "../projects/store.js";
import { getVaultService } from "../vault/runtime.js";
import { ttlForAgent } from "../vault/secret-transport.js";
import { saveUserPromptVaultCredential } from "../vault/user-prompt-vault.js";
import { installUiCards, type UiCardsRuntime } from "./index.js";
import { expandTemplate, listTemplates } from "./templates/index.js";
import { getCardVaultTickets } from "./vault-tickets.js";

/**
 * The boot call (planning/ui-cards, seams S1 to S6 wired together): the
 * catalogue's validator, data model rules and limits, the templates lane's
 * expander, the vendored A2UI v0.9.1 schemas, and the project a chat is
 * filed under. Called once from `installEasyRegistrations`, after the
 * migrations and before the first run. Everything the install needs is
 * named here and nowhere else, so the one-owner sweep has one call to read.
 *
 * The same call hands the prompt builder the template list
 * (`registerQuickListTemplateSource`), so every agent that holds `ui_show`
 * carries the quick list (planning/ui-cards/AGENT-TEACHING.md, the nano
 * layer). `listTemplates` takes no argument and is assignable as it is.
 */
export function installUiCardsAtBoot(): UiCardsRuntime {
  const runtime = installUiCards({
    validate: validateCardStructure,
    validateDataModel,
    // The expander's context carries the canon's LIMITS as the canon types
    // them; the cards runtime takes the same object as plain numbers so a
    // test can shrink a cap. One object, two readings.
    expand: (name, data, ctx) => expandTemplate(name, data, { ...ctx, limits: LIMITS }),
    limits: LIMITS,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    schemas: { serverToClient, commonTypes, catalog: easyCatalogueSchema(serverToClient) },
    resolveProjectId: (sessionKey) => getSessionProjectId(sessionKey),
    // The vault field (lane vault-field): the process's ticket store, a ticket
    // living as long as an in-memory user_prompt secret for the card's agent,
    // and the hardened user_prompt save as the one way into the vault.
    vault: {
      tickets: getCardVaultTickets(),
      ticketTtlMs: (card) => ttlForAgent(card.ownerAgentId),
      save: saveUserPromptVaultCredential,
      service: getVaultService,
    },
  });
  registerQuickListTemplateSource(listTemplates);
  const dispose = runtime.dispose;
  runtime.dispose = () => {
    registerQuickListTemplateSource(null);
    dispose();
  };
  return runtime;
}
