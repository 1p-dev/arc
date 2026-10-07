import {
  CATALOGUE_ID,
  CATALOGUE_VERSION,
  LIMITS,
  validateCardStructure,
  validateDataModel,
} from "../canon/a2ui-chat-catalogue.mjs";
import basicCatalog from "../canon/a2ui/basic_catalog.json" with { type: "json" };
import commonTypes from "../canon/a2ui/common_types.json" with { type: "json" };
import serverToClient from "../canon/a2ui/server_to_client.json" with { type: "json" };
import { getSessionProjectId } from "../projects/store.js";
import { installUiCards, type UiCardsRuntime } from "./index.js";
import { expandTemplate } from "./templates/index.js";

/**
 * The boot call (planning/ui-cards, seams S1 to S6 wired together): the
 * catalogue's validator, data model rules and limits, the templates lane's
 * expander, the vendored A2UI v0.9.1 schemas, and the project a chat is
 * filed under. Called once from `installEasyRegistrations`, after the
 * migrations and before the first run. Everything the install needs is
 * named here and nowhere else, so the one-owner sweep has one call to read.
 */
export function installUiCardsAtBoot(): UiCardsRuntime {
  return installUiCards({
    validate: validateCardStructure,
    validateDataModel,
    expand: expandTemplate,
    limits: LIMITS,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    schemas: { serverToClient, commonTypes, catalog: basicCatalog },
    resolveProjectId: (sessionKey) => getSessionProjectId(sessionKey),
  });
}
