import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import type { OpenClawConfig } from "../config/config.js";

vi.mock("../plugins/web-search-providers.js", () => ({
  resolveBundledPluginWebSearchProviders: () => [],
}));
vi.mock("../plugins/web-search-providers.runtime.js", () => ({
  resolvePluginWebSearchProviders: () => [],
}));

import { clearSecretsRuntimeSnapshot, prepareSecretsRuntimeSnapshot } from "./runtime.js";

const asConfig = (value: unknown): OpenClawConfig => value as OpenClawConfig;
const emptyAuthStore = (): AuthProfileStore => ({ version: 1, profiles: {} });
const envRef = (id: string) => ({ source: "env", provider: "default", id }) as const;
const MODEL_PROVIDER_DEGRADED = "MODEL_PROVIDER_SECRET_UNRESOLVED_DISABLED";

describe("prepareSecretsRuntimeSnapshot - optional model-provider secrets", () => {
  afterEach(() => {
    clearSecretsRuntimeSnapshot();
  });

  it("boots with one unavailable provider while resolving a working sibling", async () => {
    const snapshot = await prepareSecretsRuntimeSnapshot({
      config: asConfig({
        models: {
          providers: {
            unavailable: {
              baseUrl: "https://unavailable.example.com/v1",
              apiKey: envRef("MISSING_PROVIDER_API_KEY"),
              models: [],
            },
            working: {
              baseUrl: "https://working.example.com/v1",
              apiKey: envRef("WORKING_PROVIDER_API_KEY"),
              models: [],
            },
          },
        },
      }),
      env: { WORKING_PROVIDER_API_KEY: "working-provider-key" }, // secret-scan-ok
      loadAuthStore: emptyAuthStore,
    });

    const warning = snapshot.warnings.find(
      (entry) =>
        entry.code === MODEL_PROVIDER_DEGRADED &&
        entry.path === "models.providers.unavailable.apiKey",
    );
    expect(warning?.message).toContain("MISSING_PROVIDER_API_KEY");
    expect(snapshot.config.models?.providers?.unavailable?.apiKey).toBeUndefined();
    expect(snapshot.config.models?.providers?.working?.apiKey).toBe("working-provider-key");
  });

  it("degrades an unavailable provider header without affecting resolved headers", async () => {
    const snapshot = await prepareSecretsRuntimeSnapshot({
      config: asConfig({
        models: {
          providers: {
            custom: {
              baseUrl: "https://custom.example.com/v1",
              apiKey: "static-test-key", // secret-scan-ok
              headers: {
                Authorization: envRef("MISSING_PROVIDER_AUTH_HEADER"),
                "X-Working": envRef("WORKING_PROVIDER_HEADER"),
              },
              models: [],
            },
          },
        },
      }),
      env: { WORKING_PROVIDER_HEADER: "working-header-value" },
      loadAuthStore: emptyAuthStore,
    });

    const headers = snapshot.config.models?.providers?.custom?.headers;
    expect(headers?.Authorization).toBeUndefined();
    expect(headers?.["X-Working"]).toBe("working-header-value");
    expect(
      snapshot.warnings.some(
        (entry) =>
          entry.code === MODEL_PROVIDER_DEGRADED &&
          entry.path === "models.providers.custom.headers.Authorization" &&
          entry.message.includes("MISSING_PROVIDER_AUTH_HEADER"),
      ),
    ).toBe(true);
  });

  it("does not resolve refs belonging to a disabled provider", async () => {
    const ref = envRef("DISABLED_PROVIDER_API_KEY");
    const snapshot = await prepareSecretsRuntimeSnapshot({
      config: asConfig({
        models: {
          providers: {
            disabled: {
              enabled: false,
              baseUrl: "https://disabled.example.com/v1",
              apiKey: ref,
              models: [],
            },
          },
        },
      }),
      env: {},
      loadAuthStore: emptyAuthStore,
    });

    expect(snapshot.config.models?.providers?.disabled?.apiKey).toEqual(ref);
    expect(snapshot.warnings.some((entry) => entry.code === MODEL_PROVIDER_DEGRADED)).toBe(false);
  });
});
