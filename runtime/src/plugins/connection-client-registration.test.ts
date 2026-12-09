import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { loadPluginManifest } from "./manifest.js";
import { createPluginRegistry, type PluginRecord } from "./registry.js";
import type { PluginRuntime } from "./runtime/types.js";
import type { ConnectionClientRegistration, PluginLogger } from "./types.js";

function makeLogger(): PluginLogger {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  };
}

function makeRecord(overrides: Partial<PluginRecord> = {}): PluginRecord {
  return {
    id: "hosted-extension",
    name: "Hosted Extension",
    source: "/etc/1p/extensions/hosted-extension/index.mjs",
    rootDir: "/etc/1p/extensions/hosted-extension",
    origin: "config",
    operatorExtension: true,
    declaredConnectionClients: ["managed-oauth"],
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
    configSchema: true,
    ...overrides,
  };
}

function makeClient(overrides: Partial<ConnectionClientRegistration> = {}): ConnectionClientRegistration {
  return {
    id: "managed-oauth",
    adapters: ["google-workspace", "microsoft-365", "onedrive", "dropbox"],
    capabilities: {
      "google-workspace": ["email.send", "calendar", "drive.picked"],
      "microsoft-365": ["email.send"],
      onedrive: ["storage"],
      dropbox: ["storage"],
    },
    mayOffer: () => ({ offer: true }),
    start: async () => ({ authorizationUrl: "https://example.test/auth", expiresAt: Date.now() + 60_000 }),
    collect: async () => ({
      connection: "opaque-blob",
      accessToken: "tok", // secret-scan-ok: test fixture
      expiresAt: Date.now() + 60_000,
      scopes: ["openid"],
      capabilities: ["email.send"],
      account: { email: "user@example.test", id: "acct-1" }, // pii-ok: test fixture
    }),
    accessToken: async () => ({
      accessToken: "tok", // secret-scan-ok: test fixture
      expiresAt: Date.now() + 60_000,
    }),
    revoke: async () => {},
    ...overrides,
  };
}

function makeHarness() {
  return createPluginRegistry({
    logger: makeLogger(),
    runtime: {} as PluginRuntime,
    suppressGlobalCommands: true,
  });
}

describe("api.registerConnectionClient", () => {
  it("registers a declared connection client from a trusted operator extension", () => {
    const { registry, createApi } = makeHarness();
    const record = makeRecord();
    const api = createApi(record, { config: {} as PlayerOneConfig });

    api.registerConnectionClient(makeClient());

    expect(registry.diagnostics).toEqual([]);
    expect(registry.connectionClients).toHaveLength(1);
    expect(registry.connectionClients?.[0]).toMatchObject({
      pluginId: "hosted-extension",
      operatorExtension: true,
      client: {
        id: "managed-oauth",
        adapters: ["google-workspace", "microsoft-365", "onedrive", "dropbox"],
      },
    });
    expect(record.connectionClientIds).toEqual(["managed-oauth"]);
  });

  it("refuses registration from non-operator plugins including bundled plugins", () => {
    for (const origin of ["workspace", "global", "config", "bundled"] as const) {
      const { registry, createApi } = makeHarness();
      const record = makeRecord({
        id: `plugin-${origin}`,
        origin,
        operatorExtension: undefined,
        declaredConnectionClients: ["managed-oauth"],
      });
      const api = createApi(record, { config: {} as PlayerOneConfig });

      api.registerConnectionClient(makeClient());

      expect(registry.connectionClients).toEqual([]);
      expect(registry.diagnostics).toContainEqual(
        expect.objectContaining({
          level: "error",
          pluginId: `plugin-${origin}`,
          message: expect.stringContaining("requires a trusted operator extension"),
        }),
      );
    }
  });

  it("refuses registration when client id is not declared in manifest connectionClients", () => {
    const { registry, createApi } = makeHarness();
    const record = makeRecord({ declaredConnectionClients: ["other-client"] });
    const api = createApi(record, { config: {} as PlayerOneConfig });

    api.registerConnectionClient(makeClient({ id: "managed-oauth" }));

    expect(registry.connectionClients).toEqual([]);
    expect(registry.diagnostics).toContainEqual(
      expect.objectContaining({
        level: "error",
        message: expect.stringContaining('not declared in manifest connectionClients'),
      }),
    );
  });

  it("refuses duplicate client ids across plugins", () => {
    const { registry, createApi } = makeHarness();
    const first = makeRecord({ id: "ext-a", declaredConnectionClients: ["managed-oauth"] });
    const second = makeRecord({ id: "ext-b", declaredConnectionClients: ["managed-oauth"] });

    createApi(first, { config: {} as PlayerOneConfig }).registerConnectionClient(makeClient());
    createApi(second, { config: {} as PlayerOneConfig }).registerConnectionClient(makeClient());

    expect(registry.connectionClients).toHaveLength(1);
    expect(registry.diagnostics).toContainEqual(
      expect.objectContaining({
        level: "error",
        pluginId: "ext-b",
        message: expect.stringContaining("already registered"),
      }),
    );
  });

  it("refuses unsupported adapters or capabilities", () => {
    const { registry, createApi } = makeHarness();
    const record = makeRecord({ declaredConnectionClients: ["bad-adapter", "bad-cap"] });
    const api = createApi(record, { config: {} as PlayerOneConfig });

    api.registerConnectionClient(
      makeClient({
        id: "bad-adapter",
        adapters: ["custom-oauth" as unknown as "dropbox"],
      }),
    );
    api.registerConnectionClient(
      makeClient({
        id: "bad-cap",
        adapters: ["dropbox"],
        capabilities: { dropbox: ["unknown.cap" as unknown as "storage"] },
      }),
    );

    expect(registry.connectionClients).toEqual([]);
    expect(registry.diagnostics).toHaveLength(2);
  });

  it("parses connectionClients from 1p.plugin.json manifests", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "connection-client-manifest-"));
    try {
      fs.writeFileSync(
        path.join(dir, "1p.plugin.json"),
        JSON.stringify({
          id: "hosted-extension",
          configSchema: { type: "object" },
          connectionClients: ["managed-oauth"],
        }),
      );
      const loaded = loadPluginManifest(dir);
      expect(loaded.ok).toBe(true);
      if (loaded.ok) {
        expect(loaded.manifest.connectionClients).toEqual(["managed-oauth"]);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
