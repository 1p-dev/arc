import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import type { PlayerOneConfig } from "../config/config.js";

vi.mock("../plugins/web-search-providers.js", () => ({
  resolveBundledPluginWebSearchProviders: () => [],
}));
vi.mock("../plugins/web-search-providers.runtime.js", () => ({
  resolvePluginWebSearchProviders: () => [],
}));

import { clearSecretsRuntimeSnapshot, prepareSecretsRuntimeSnapshot } from "./runtime.js";

const asConfig = (value: unknown): PlayerOneConfig => value as PlayerOneConfig;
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
              headers: { Authorization: envRef("MISSING_PROVIDER_AUTH_HEADER") },
              models: [],
            },
            working: {
              baseUrl: "https://working.example.com/v1",
              headers: { Authorization: envRef("WORKING_SIBLING_AUTH_HEADER") },
              models: [],
            },
          },
        },
      }),
      env: { WORKING_SIBLING_AUTH_HEADER: "working-sibling-header" },
      loadAuthStore: emptyAuthStore,
    });

    const warning = snapshot.warnings.find(
      (entry) =>
        entry.code === MODEL_PROVIDER_DEGRADED && entry.path === "models.providers.unavailable.headers.Authorization",
    );
    expect(warning?.message).toContain("MISSING_PROVIDER_AUTH_HEADER");
    expect(snapshot.config.models?.providers?.unavailable?.headers?.Authorization).toBeUndefined();
    expect(snapshot.config.models?.providers?.working?.headers?.Authorization).toBe("working-sibling-header");
  });

  it("degrades an unavailable provider header without affecting resolved headers", async () => {
    const snapshot = await prepareSecretsRuntimeSnapshot({
      config: asConfig({
        models: {
          providers: {
            custom: {
              baseUrl: "https://custom.example.com/v1",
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
    const ref = envRef("DISABLED_PROVIDER_AUTH_HEADER");
    const snapshot = await prepareSecretsRuntimeSnapshot({
      config: asConfig({
        models: {
          providers: {
            disabled: {
              enabled: false,
              baseUrl: "https://disabled.example.com/v1",
              headers: { Authorization: ref },
              models: [],
            },
          },
        },
      }),
      env: {},
      loadAuthStore: emptyAuthStore,
    });

    expect(snapshot.config.models?.providers?.disabled?.headers?.Authorization).toEqual(ref);
    expect(snapshot.warnings.some((entry) => entry.code === MODEL_PROVIDER_DEGRADED)).toBe(false);
  });
});
