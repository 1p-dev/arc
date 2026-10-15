/**
 * The catalogue schema ajv sees at `ui_show`.
 *
 * The official v0.9.1 `basic_catalog.json` knows eighteen components and the
 * Material icon names. Player One's catalogue is thirty components with its own
 * props, enums and lucide icons, and the canon's `validateCardStructure`
 * (seam S1) is the one place those rules live. Handing ajv the official
 * catalogue made `ui_show` refuse every Player One component and prop (found on
 * 2026-10-08 by the skill lane: `unknown component "ChoiceCards"`, `unknown
 * property "tone"`), so ajv now checks only what the canon does not: the
 * message envelope and the component shell (an object with a string `id` and
 * a `component` naming one of the canon's components). Everything inside a
 * component is the canon's to judge.
 */
import { COMPONENT_NAMES } from "../canon/a2ui-chat-catalogue.mjs";

type JsonObject = Record<string, unknown>;

/** The alias `server_to_client.json` resolves `catalog.json` against: its own `$id`'s directory. */
export function catalogueIdFor(serverToClient: JsonObject | undefined): string {
  const base =
    typeof serverToClient?.$id === "string"
      ? serverToClient.$id
      : "https://a2ui.org/specification/v0_9/server_to_client.json";
  return new URL("catalog.json", base).toString();
}

/** A catalogue whose component branches accept any Player One component shell; the canon checks the rest. */
export function playerOneCatalogueSchema(serverToClient: JsonObject | undefined): JsonObject {
  const names = [...COMPONENT_NAMES];
  const shell = (name: string): JsonObject => ({
    type: "object",
    required: ["id", "component"],
    properties: { id: { type: "string", minLength: 1 }, component: { const: name } },
    additionalProperties: true,
  });
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: catalogueIdFor(serverToClient),
    title: "Player One chat card catalogue (shell only; the canon owns the props)",
    components: Object.fromEntries(names.map((name) => [name, shell(name)])),
    $defs: {
      theme: {},
      anyComponent: {
        type: "object",
        required: ["id", "component"],
        properties: { id: { type: "string", minLength: 1 }, component: { enum: names } },
        additionalProperties: true,
      },
    },
  };
}
