/**
 * A channel's contributed `message` fields are never required.
 *
 * Telegram contributed `buttons` without `Type.Optional`, and because the tool
 * has one schema across every action, a plain send with no buttons was rejected
 * with "must have required property 'buttons'". That killed the only delivery
 * path of a scheduled task, with nobody told. The invariant now lives in the
 * merge, so it holds for the real adapter and for any plugin that gets it wrong.
 */

import { Ajv } from "ajv";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { telegramMessageActions } from "../../../extensions/telegram/src/channel-actions.js";
import type { ChannelPlugin } from "../../channels/plugins/types.js";
import { createMessageToolCardSchema } from "../../plugin-sdk/channel-actions.js";
import { createMessageToolButtonsSchema } from "../../plugin-sdk/channel-actions.js";

type CreateMessageTool = typeof import("./message-tool.js").createMessageTool;
type SetActivePluginRegistry = typeof import("../../plugins/runtime.js").setActivePluginRegistry;
type CreateTestRegistry = typeof import("../../test-utils/channel-plugins.js").createTestRegistry;

let createMessageTool: CreateMessageTool;
let setActivePluginRegistry: SetActivePluginRegistry;
let createTestRegistry: CreateTestRegistry;

/** A telegram config with a token and shipped defaults, which enables buttons. */
const TELEGRAM_CONFIG = {
  channels: { telegram: { enabled: true, botToken: "123:abc" } },
} as never;

function channelPlugin(id: string, actions: ChannelPlugin["actions"]): ChannelPlugin {
  return {
    id: id as ChannelPlugin["id"],
    meta: {
      id: id as ChannelPlugin["id"],
      label: id,
      selectionLabel: id,
      docsPath: `/channels/${id}`,
      blurb: `${id} test plugin.`,
    },
    capabilities: { chatTypes: ["direct", "group"], media: true },
    config: { listAccountIds: () => ["default"], resolveAccount: () => ({}) },
    actions,
  } as ChannelPlugin;
}

function registerChannels(plugins: ChannelPlugin[]) {
  setActivePluginRegistry(
    createTestRegistry(plugins.map((plugin) => ({ pluginId: plugin.id, plugin, source: "test" }))),
  );
}

function requiredProperties(tool: ReturnType<CreateMessageTool>): string[] {
  return (tool.parameters as { required?: string[] }).required ?? [];
}

/**
 * Validate against the built schema the way a consumer does.
 *
 * Ajv, not TypeBox's `Value.Check`: the tool's action enum is a `Type.Unsafe`
 * node with no TypeBox kind, so `Value.Check` throws "Unknown type" on the
 * whole schema. Ajv reads it as the plain JSON Schema it is advertised as, and
 * "must have required property 'buttons'" was an Ajv message in the first place.
 */
function validate(tool: ReturnType<CreateMessageTool>, args: Record<string, unknown>) {
  const ajv = new Ajv({ strict: false, allErrors: true });
  const check = ajv.compile(tool.parameters as object);
  return { ok: check(args), errors: ajv.errorsText(check.errors) };
}

beforeAll(async () => {
  ({ setActivePluginRegistry } = await import("../../plugins/runtime.js"));
  ({ createTestRegistry } = await import("../../test-utils/channel-plugins.js"));
  ({ createMessageTool } = await import("./message-tool.js"));
});

beforeEach(() => {
  setActivePluginRegistry(createTestRegistry([]));
});

describe("contributed message-tool fields", () => {
  it("lets Telegram send without buttons, through the real adapter's contribution", () => {
    registerChannels([channelPlugin("telegram", telegramMessageActions)]);
    const tool = createMessageTool({ config: TELEGRAM_CONFIG, currentChannelProvider: "telegram" });

    const properties = (tool.parameters as { properties?: Record<string, unknown> }).properties ?? {};
    expect(properties.buttons, "the real Telegram adapter still contributes buttons").toBeDefined();
    expect(requiredProperties(tool)).not.toContain("buttons");
    expect(validate(tool, { action: "send", to: "telegram:123", text: "hello" })).toEqual({
      ok: true,
      errors: "No errors",
    });
    expect(
      validate(tool, {
        action: "send",
        to: "telegram:123",
        text: "hello",
        buttons: [[{ text: "Yes", callback_data: "yes" }]],
      }).ok,
    ).toBe(true);
  });

  it("optionalises what a plugin contributes, however the plugin declared it", () => {
    // Both fields are contributed the wrong way round on purpose: this is what
    // Telegram, Feishu and MS Teams all shipped, and what any third-party
    // channel plugin can still do.
    registerChannels([
      channelPlugin("telegram", {
        describeMessageTool: () => ({
          actions: ["send"],
          capabilities: ["buttons"],
          schema: { properties: { buttons: createMessageToolButtonsSchema() } },
        }),
      }),
      channelPlugin("feishu", {
        describeMessageTool: () => ({
          actions: ["send"],
          capabilities: ["cards"],
          schema: { properties: { card: createMessageToolCardSchema() }, visibility: "all-configured" },
        }),
      }),
    ]);
    const tool = createMessageTool({ config: TELEGRAM_CONFIG, currentChannelProvider: "telegram" });

    expect(requiredProperties(tool)).toEqual(["action"]);
    expect(validate(tool, { action: "send", to: "telegram:123", text: "hello" })).toEqual({
      ok: true,
      errors: "No errors",
    });
  });
});
