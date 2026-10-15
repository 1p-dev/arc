import { describe, expect, it } from "vitest";
import { COMPONENT_NAMES, validateCardStructure, validateDataModel, LIMITS } from "../canon/a2ui-chat-catalogue.mjs";
import commonTypes from "../canon/a2ui/common_types.json" with { type: "json" };
import serverToClient from "../canon/a2ui/server_to_client.json" with { type: "json" };
import { catalogueIdFor, playerOneCatalogueSchema } from "./catalogue-schema.js";
import { createCardValidator } from "./validate.js";

const schemas = { serverToClient, commonTypes, catalog: playerOneCatalogueSchema(serverToClient) };

function validator() {
  return createCardValidator({ validateCardStructure, validateDataModel, limits: { ...LIMITS }, schemas });
}

describe("the catalogue ajv sees at ui_show", () => {
  it("is addressed where the envelope's $ref expects it", () => {
    expect(catalogueIdFor(serverToClient)).toBe("https://a2ui.org/specification/v0_9/catalog.json");
    expect(playerOneCatalogueSchema(serverToClient).$id).toBe(catalogueIdFor(serverToClient));
  });

  it("names every canon component and nothing else", () => {
    const schema = playerOneCatalogueSchema(serverToClient);
    expect(Object.keys(schema.components as object).toSorted()).toEqual([...COMPONENT_NAMES].toSorted());
  });

  it("lets a Player One component with Player One props through to the canon", () => {
    const result = validator().validate({
      spec: {
        components: [
          { id: "root", component: "Column", children: ["pick", "tone"] },
          {
            id: "pick",
            component: "ChoiceCards",
            options: [
              { value: "a", title: "Harbour House" },
              { value: "b", title: "Hill Lodge" },
            ],
            value: { path: "/selection" },
            action: { event: { name: "choose" } },
          },
          { id: "tone", component: "Badge", label: "Running", tone: { path: "/tone" } },
        ],
      },
      data: { selection: [], tone: "info" },
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });

  it("still refuses what the canon refuses, and a component the canon does not know", () => {
    const unknown = validator().validate({
      spec: { components: [{ id: "root", component: "Marquee", text: "x" }] },
      data: {},
    });
    expect(unknown.ok).toBe(false);
    const badTone = validator().validate({
      spec: { components: [{ id: "root", component: "Badge", label: "x", tone: "loud" }] },
      data: {},
    });
    expect(badTone.ok).toBe(false);
  });
});
