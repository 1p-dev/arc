import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { beforeAll, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../../../plugins/sdk-alias.js";
import { recordPluginTool } from "../registry/catalog.js";
import { isOwnerOnlyToolName, teachOwnerOnlyToolName } from "./owner-only.js";

/**
 * The learned owner-only name set is ONE across the plugin loader's second
 * graph. The boot probe teaches it from the plugin graph (the plugin's
 * `api.registerTool` wrapper reaches `recordPluginTool` through the
 * `player-one-tool-registry` seam) and dispatch reads it from the core graph; the
 * plugin's `tools_load` reads it back through the `tool-policy` seam. A
 * module-scoped Set would hold two halves and every half would answer "no"
 * for the other's names, silently.
 */

type PluginSdkToolPolicy = typeof import("../../../plugin-sdk/tool-policy.js");
type PluginSdkToolRegistry = typeof import("../registry/catalog.js");

let pluginPolicy: PluginSdkToolPolicy;
let pluginRegistry: PluginSdkToolRegistry;

beforeAll(async () => {
  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  expect(aliasMap["player-one/plugin-sdk/tool-policy"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/tool-policy\.ts$/,
  );
  const jiti = createJiti(import.meta.url, { ...buildPluginLoaderJitiOptions(aliasMap), tryNative: false });
  pluginPolicy = await jiti.import("player-one/plugin-sdk/tool-policy");
  pluginRegistry = await jiti.import(join(dirname(fileURLToPath(import.meta.url)), "..", "registry", "catalog.ts"));
});

describe("the owner-only name set is one across the plugin loader's second graph", () => {
  it("is a genuinely separate module evaluation", () => {
    expect(pluginPolicy.isOwnerOnlyToolName).not.toBe(isOwnerOnlyToolName);
    expect(pluginRegistry.recordPluginTool).not.toBe(recordPluginTool);
  });

  it("answers in core what the plugin graph's boot probe taught", () => {
    expect(isOwnerOnlyToolName("zz_graph_probe_taught")).toBe(false);
    pluginRegistry.recordPluginTool({
      name: "zz_graph_probe_taught",
      description: "declared owner-only at registration",
      ownerOnly: true,
    });
    expect(isOwnerOnlyToolName("zz_graph_probe_taught")).toBe(true);
  });

  it("answers in the plugin graph what core's dispatch taught", () => {
    expect(pluginPolicy.isOwnerOnlyToolName("zz_graph_dispatch_taught")).toBe(false);
    teachOwnerOnlyToolName("zz_graph_dispatch_taught");
    expect(pluginPolicy.isOwnerOnlyToolName("zz_graph_dispatch_taught")).toBe(true);
  });

  it("seeds both graphs identically", () => {
    expect([...pluginPolicy.OWNER_ONLY_TOOL_NAME_FALLBACKS]).toEqual([
      "whatsapp_login",
      "cron",
      "gateway",
      "nodes",
      "connections",
      "channel_pairing",
      "channel_inbound",
      "webhook",
      "team_chat_display",
      "memory_accounts",
      "harness_pools",
      "harness_computer_consent",
      "harness_setup",
      "trash",
      "sessions_delete",
      "sessions_restore_from_trash",
      "sessions_batch",
      "sessions_recover_all",
      "sessions_repoint",
      "sessions_adopt",
    ]);
  });
});
