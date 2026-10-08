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
import { getUiCardsRuntime, installUiCards, type UiCardsRuntime } from "./index.js";
import { installUiTemplatesRegistryAtBoot } from "./registry/boot.js";
import { getCardVaultTickets } from "./vault-tickets.js";

/**
 * The boot call (planning/ui-cards, seams S1 to S6 wired together): the
 * catalogue's validator, data model rules and limits, the templates lane's
 * expander, the vendored A2UI v0.9.1 schemas, and the project a chat is
 * filed under. Called once from `installEasyRegistrations`, after the
 * migrations and before the first run. Everything the install needs is
 * named here and nowhere else, so the one-owner sweep has one call to read.
 *
 * The card registry is installed first (`registry/boot.ts`): it syncs the
 * built-ins into easy.db and supplies the expander, so a template name
 * resolves in the chat's project and a project's own template shadows the
 * built-in with the same slug. The same call hands the prompt builder the
 * registry's quick-list source (`registerQuickListTemplateSource`), so every
 * agent that holds `ui_show` carries its project's quick list
 * (planning/ui-cards/AGENT-TEACHING.md, the nano layer).
 */
export function installUiCardsAtBoot(): UiCardsRuntime {
  const registry = installUiTemplatesRegistryAtBoot({ cards: () => getUiCardsRuntime()?.store ?? null });
  const runtime = installUiCards({
    validate: validateCardStructure,
    validateDataModel,
    // The registry's expander hands a built-in to the templates lane's with
    // the canon's LIMITS as the canon types them; the cards runtime takes the
    // same object as plain numbers so a test can shrink a cap.
    expand: registry.expand,
    limits: LIMITS,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    schemas: { serverToClient, commonTypes, catalog: easyCatalogueSchema(serverToClient) },
    resolveProjectId: (sessionKey) => getSessionProjectId(sessionKey),
    // A template asked for with no data is taught from the registry, in the chat's project (DECISIONS 49).
    templateGuide: (name, sessionKey, options) => registry.guide(name, getSessionProjectId(sessionKey), options),
    // Its data's schema, as the expander resolves the name, so a picture is filled only where the template takes one (DECISIONS 52).
    templateSchema: (name, { projectId, version, builtinOnly }) =>
      registry.schema(name, projectId ?? "", version, builtinOnly ? { builtinOnly: true } : undefined),
    // The vault field (lane vault-field): the process's ticket store, a ticket
    // living as long as an in-memory secret for the card's agent, and the
    // hardened capture save as the one way into the vault.
    vault: {
      tickets: getCardVaultTickets(),
      ticketTtlMs: (card) => ttlForAgent(card.ownerAgentId),
      save: saveUserPromptVaultCredential,
      service: getVaultService,
    },
  });
  registerQuickListTemplateSource(registry.quickListSource);
  const dispose = runtime.dispose;
  runtime.dispose = () => {
    registerQuickListTemplateSource(null);
    registry.dispose();
    dispose();
  };
  return runtime;
}
