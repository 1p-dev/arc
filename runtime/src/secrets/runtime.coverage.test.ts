import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import type { PlayerOneConfig } from "../config/config.js";
import { getPath, setPathCreateStrict } from "./path-utils.js";
import { listSecretTargetRegistryEntries } from "./target-registry.js";

type SecretRegistryEntry = ReturnType<typeof listSecretTargetRegistryEntries>[number];

// No registry target configures web search (its keys were retired, 2026-11-12),
// so no provider list is read; these keep the plugin loader out of this test.
const mockedModuleIds = ["../plugins/web-search-providers.js", "../plugins/web-search-providers.runtime.js"] as const;

let clearSecretsRuntimeSnapshot: typeof import("./runtime.js").clearSecretsRuntimeSnapshot;
let prepareSecretsRuntimeSnapshot: typeof import("./runtime.js").prepareSecretsRuntimeSnapshot;

vi.mock("../plugins/web-search-providers.js", () => ({
  resolveBundledPluginWebSearchProviders: vi.fn(() => []),
}));

vi.mock("../plugins/web-search-providers.runtime.js", () => ({
  resolvePluginWebSearchProviders: vi.fn(() => []),
}));

function toConcretePathSegments(pathPattern: string): string[] {
  const segments = pathPattern.split(".").filter(Boolean);
  const out: string[] = [];
  for (const segment of segments) {
    if (segment === "*") {
      out.push("sample");
      continue;
    }
    if (segment.endsWith("[]")) {
      out.push(segment.slice(0, -2), "0");
      continue;
    }
    out.push(segment);
  }
  return out;
}

function buildConfigForPlayerOneTarget(entry: SecretRegistryEntry, envId: string): PlayerOneConfig {
  const config = {} as PlayerOneConfig;
  const refTargetPath =
    entry.secretShape === "sibling_ref" && entry.refPathPattern // pragma: allowlist secret
      ? entry.refPathPattern
      : entry.pathPattern;
  setPathCreateStrict(config, toConcretePathSegments(refTargetPath), {
    source: "env",
    provider: "default",
    id: envId,
  });
  if (entry.id === "gateway.auth.password") {
    setPathCreateStrict(config, ["gateway", "auth", "mode"], "password");
  }
  if (entry.id === "gateway.remote.token" || entry.id === "gateway.remote.password") {
    setPathCreateStrict(config, ["gateway", "mode"], "remote");
    setPathCreateStrict(config, ["gateway", "remote", "url"], "wss://gateway.example");
  }
  if (entry.id === "hooks.token") {
    setPathCreateStrict(config, ["hooks", "enabled"], true);
  }
  if (entry.id === "channels.telegram.webhookSecret") {
    setPathCreateStrict(config, ["channels", "telegram", "webhookUrl"], "https://example.com/hook");
  }
  if (entry.id === "channels.telegram.accounts.*.webhookSecret") {
    setPathCreateStrict(
      config,
      ["channels", "telegram", "accounts", "sample", "webhookUrl"],
      "https://example.com/hook",
    );
  }
  if (entry.id === "channels.slack.signingSecret") {
    setPathCreateStrict(config, ["channels", "slack", "mode"], "http");
  }
  if (entry.id === "channels.slack.accounts.*.signingSecret") {
    setPathCreateStrict(config, ["channels", "slack", "accounts", "sample", "mode"], "http");
  }
  if (entry.id === "channels.zalo.webhookSecret") {
    setPathCreateStrict(config, ["channels", "zalo", "webhookUrl"], "https://example.com/hook");
  }
  if (entry.id === "channels.zalo.accounts.*.webhookSecret") {
    setPathCreateStrict(config, ["channels", "zalo", "accounts", "sample", "webhookUrl"], "https://example.com/hook");
  }
  if (entry.id === "channels.feishu.verificationToken") {
    setPathCreateStrict(config, ["channels", "feishu", "connectionMode"], "webhook");
  }
  if (entry.id === "channels.feishu.encryptKey") {
    setPathCreateStrict(config, ["channels", "feishu", "connectionMode"], "webhook");
  }
  if (entry.id === "channels.feishu.accounts.*.verificationToken") {
    setPathCreateStrict(config, ["channels", "feishu", "accounts", "sample", "connectionMode"], "webhook");
  }
  if (entry.id === "channels.feishu.accounts.*.encryptKey") {
    setPathCreateStrict(config, ["channels", "feishu", "accounts", "sample", "connectionMode"], "webhook");
  }
  const voiceCallConfig = ["plugins", "entries", "voice-call", "config"];
  if (entry.id === "plugins.entries.voice-call.config.telnyx.apiKey") {
    setPathCreateStrict(config, [...voiceCallConfig, "provider"], "telnyx");
  }
  if (entry.id === "plugins.entries.voice-call.config.twilio.authToken") {
    setPathCreateStrict(config, [...voiceCallConfig, "provider"], "twilio");
  }
  if (entry.id === "plugins.entries.voice-call.config.plivo.authToken") {
    setPathCreateStrict(config, [...voiceCallConfig, "provider"], "plivo");
  }
  if (entry.id === "plugins.entries.voice-call.config.tunnel.ngrokAuthToken") {
    setPathCreateStrict(config, [...voiceCallConfig, "tunnel", "provider"], "ngrok");
  }
  return config;
}

/**
 * A file reference: one to the environment is no connection, and the
 * collector drops such a profile (operator, 2026-11-13).
 */
function buildAuthStoreForTarget(entry: SecretRegistryEntry, secretId: string): AuthProfileStore {
  const ref = { source: "file" as const, provider: "default", id: `/${secretId}` };
  if (entry.authProfileType === "token") {
    return {
      version: 1 as const,
      profiles: {
        sample: {
          type: "token" as const,
          provider: "sample-provider",
          token: "legacy-token",
          tokenRef: ref,
        },
      },
    };
  }
  return {
    version: 1 as const,
    profiles: {
      sample: {
        type: "api_key" as const,
        provider: "sample-provider",
        key: "legacy-key",
        keyRef: ref,
      },
    },
  };
}

describe("secrets runtime target coverage", () => {
  afterEach(() => {
    clearSecretsRuntimeSnapshot();
  });

  beforeEach(async () => {
    vi.resetModules();
    ({ clearSecretsRuntimeSnapshot, prepareSecretsRuntimeSnapshot } = await import("./runtime.js"));
  });

  afterAll(() => {
    for (const id of mockedModuleIds) {
      vi.doUnmock(id);
    }
    vi.resetModules();
  });

  it("handles every 1p.json registry target when configured as active", async () => {
    const entries = listSecretTargetRegistryEntries().filter((entry) => entry.configFile === "1p.json");
    for (const [index, entry] of entries.entries()) {
      const envId = `PLAYER_ONE_SECRET_TARGET_${index}`;
      const expectedValue = `resolved-${entry.id}`;
      const snapshot = await prepareSecretsRuntimeSnapshot({
        config: buildConfigForPlayerOneTarget(entry, envId),
        env: { [envId]: expectedValue },
        agentDirs: ["/tmp/player-one-agent-main"],
        loadAuthStore: () => ({ version: 1, profiles: {} }),
      });
      const resolved = getPath(snapshot.config, toConcretePathSegments(entry.pathPattern));
      if (entry.expectedResolvedValue === "string") {
        expect(resolved).toBe(expectedValue);
      } else {
        expect(typeof resolved === "string" || (resolved && typeof resolved === "object")).toBe(true);
      }
    }
  });

  it("handles every auth-profiles registry target", async () => {
    const entries = listSecretTargetRegistryEntries().filter((entry) => entry.configFile === "auth-profiles.json");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-auth-targets-"));
    try {
      for (const [index, entry] of entries.entries()) {
        const secretId = `PLAYER_ONE_AUTH_SECRET_TARGET_${index}`;
        const expectedValue = `resolved-${entry.id}`;
        const file = path.join(dir, `secrets-${index}.json`);
        await fs.writeFile(file, `${JSON.stringify({ [secretId]: expectedValue })}\n`, { mode: 0o600 });
        const snapshot = await prepareSecretsRuntimeSnapshot({
          config: {
            secrets: {
              providers: {
                default: {
                  source: "file",
                  path: file,
                  mode: "json",
                  ...(process.platform === "win32" ? { allowInsecurePath: true } : {}),
                },
              },
            },
          } as PlayerOneConfig,
          env: {},
          agentDirs: ["/tmp/player-one-agent-main"],
          loadAuthStore: () => buildAuthStoreForTarget(entry, secretId),
        });
        const store = snapshot.authStores[0]?.store;
        expect(store).toBeDefined();
        const resolved = getPath(store, toConcretePathSegments(entry.pathPattern));
        expect(resolved).toBe(expectedValue);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
