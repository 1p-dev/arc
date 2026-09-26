/**
 * A `tool_update` reaches the model on the next turn, without a restart.
 *
 * Core tool registration is keyed by the tool's name and the first factory
 * holds (`plugins/core-registrations.ts`), so the factory `registerOne` adds on
 * an update is refused and the boot-time one keeps serving the tool. It used to
 * serve the boot-time description and input schema with it, while `execute`
 * ran the new definition read from disk. Pinned through the real registrar,
 * the real catalogue and the real keyed registry, with the recorder shaped as
 * `agents/tools/core-tools-install.ts` shapes it.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  clearCoreToolFactoriesForTest,
  coreToolFactories,
  registerCoreToolFactory,
  type CoreToolFactory,
} from "../../../plugins/core-registrations.js";
import { setCatalogue } from "./catalogue.js";
import { registerOne } from "./registrar.js";
import type { DynamicToolDefinition } from "./schema.js";

const stubCtx = { agentId: "__registry_probe__", sessionKey: "", workspaceDir: "" };

/** The core recorder's shape: probe for the name, register under it. */
const api = {
  logger: { info: () => {}, warn: () => {} },
  registerTool: (factory: (ctx: unknown) => unknown) => {
    const built = factory(stubCtx) as { name?: string } | null;
    registerCoreToolFactory(factory as CoreToolFactory, built?.name);
  },
};

function definition(version: number, description: string, property: string): DynamicToolDefinition {
  return {
    name: "weather_lookup",
    description,
    input_schema: { type: "object", required: [property], properties: { [property]: { type: "string" } } },
    impl: { kind: "http", method: "GET", url: "https://weather.example/v1" },
    response: {},
    createdAt: "2026-09-26T00:00:00Z",
    createdBy: "main",
    version,
  } as unknown as DynamicToolDefinition;
}

afterEach(() => {
  clearCoreToolFactoriesForTest();
  setCatalogue([]);
});

describe("a dynamic tool's declaration after tool_update", () => {
  it("is the new one on the next turn, from the one registered factory", () => {
    clearCoreToolFactoriesForTest();
    expect(registerOne(api, definition(1, "Look up the weather for a city.", "city"))).toBe(true);
    expect(registerOne(api, definition(2, "Look up the weather for a postcode.", "postcode"))).toBe(true);

    // THE CONTROL: the update's factory was refused by the key, so the first
    // one is still the one a turn builds from.
    const factories = coreToolFactories();
    expect(factories).toHaveLength(1);

    const tool = factories[0](stubCtx) as unknown as {
      description: string;
      parameters: { required: string[]; properties: Record<string, unknown> };
    };
    expect(tool.description).toBe("Look up the weather for a postcode.");
    expect(tool.parameters.required).toEqual(["postcode"]);
    expect(Object.keys(tool.parameters.properties)).toEqual(["postcode"]);
  });
});
