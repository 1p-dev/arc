import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearProviderLimitResetsForTests,
  getProviderLimitResets,
  type ProviderLimitResetSupport,
} from "../infra/provider-usage.limit-reset-support.js";
import { createPluginRegistry, type PluginRecord } from "./registry.js";

const limitResets: ProviderLimitResetSupport = { calls: [] };

const record = (change: Partial<PluginRecord>): PluginRecord => ({
  id: "example-pack",
  name: "example-pack",
  source: "/example/index.mjs",
  origin: "global",
  enabled: true,
  status: "loaded",
  toolNames: [],
  hookNames: [],
  channelIds: [],
  providerIds: [],
  speechProviderIds: [],
  mediaUnderstandingProviderIds: [],
  imageGenerationProviderIds: [],
  webSearchProviderIds: [],
  gatewayMethods: [],
  cliCommands: [],
  services: [],
  commands: [],
  httpRoutes: 0,
  hookCount: 0,
  configSchema: false,
  ...change,
});

function register(change: Partial<PluginRecord>) {
  const registry = createPluginRegistry({
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    runtime: {} as never,
  });
  registry.registerProvider(record(change), { id: "example", label: "Example", auth: [], limitResets });
  return registry.registry.providers.map((entry) => entry.provider.id);
}

describe("a plugin's declared limit reset requests", () => {
  beforeEach(() => clearProviderLimitResetsForTests());
  afterEach(() => clearProviderLimitResetsForTests());

  it.each([
    ["a bundled plugin", { origin: "bundled" as const }],
    [
      "a trusted operator extension",
      { origin: "config" as const, operatorExtension: true as const, declaredProviderIds: ["example"] },
    ],
  ])("are taken from %s", (_name, change) => {
    expect(register(change)).toEqual(["example"]);
    expect(getProviderLimitResets("example")).toBe(limitResets);
  });

  it.each(["global", "workspace", "config"] as const)("are ignored from an untrusted %s plugin", (origin) => {
    expect(register({ origin })).toEqual(["example"]);
    expect(getProviderLimitResets("example")).toBeUndefined();
  });
});
