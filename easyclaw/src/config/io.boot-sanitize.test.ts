import { existsSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearConfigCache,
  clearConfigSnapshotCache,
  clearRuntimeConfigSnapshot,
  loadConfig,
  readGatewayBootConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "./io.js";
import { withTempHomeConfig, writeOpenClawConfig } from "./test-helpers.js";

// A realistic, schema-valid config resembling a tenant openclaw.json: agents,
// multiple channels, gateway auth, models, session.
const REAL_CONFIG = {
  agents: {
    defaults: {
      model: {
        primary: "anthropic/claude-sonnet-4-6",
        fallbacks: ["anthropic/claude-opus-4-6"],
      },
    },
    list: [{ id: "main" }],
  },
  channels: {
    whatsapp: {
      dmPolicy: "allowlist",
      allowFrom: ["+15555550123"],
      groups: { "*": { requireMention: true } },
    },
    telegram: {
      enabled: true,
      botToken: "tg-token-value", // secret-scan-ok (test fixture, not a real secret)
      allowFrom: ["123456789"],
    },
  },
  session: { scope: "per-sender" },
  gateway: { auth: { mode: "token", token: "a-secret-token" } }, // secret-scan-ok (test fixture)
};

// Real config from incident 2026-06-20 (tenant-3c4d5e60), loaded from gitignored
// .local/ when present (it carries operator PII) and skipped otherwise.
function loadIncidentConfig(): Record<string, unknown> | null {
  const candidates = [
    path.resolve(process.cwd(), "..", ".local", "openclaw-3c4d5e60-failed-telegram.json"),
    path.resolve(process.cwd(), ".local", "openclaw-3c4d5e60-failed-telegram.json"),
  ];
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) {
        return JSON.parse(readFileSync(candidate, "utf-8")) as Record<string, unknown>;
      }
    } catch {
      // try next / skip
    }
  }
  return null;
}

const incidentConfig = loadIncidentConfig();

describe("readGatewayBootConfigSnapshot", () => {
  beforeEach(() => {
    clearConfigCache();
    clearConfigSnapshotCache();
    clearRuntimeConfigSnapshot();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    delete process.env.OPENCLAW_DISABLE_BOOT_CONFIG_SANITIZE;
    clearRuntimeConfigSnapshot();
  });

  it("leaves a valid real-world config untouched (not sanitized)", async () => {
    await withTempHomeConfig(REAL_CONFIG, async () => {
      const snapshot = await readGatewayBootConfigSnapshot();
      expect(snapshot.valid).toBe(true);
      expect(snapshot.droppedPaths ?? []).toEqual([]);
      expect(snapshot.sanitized).toBeFalsy();
      expect(snapshot.config.channels?.whatsapp?.dmPolicy).toBe("allowlist");
      expect(((snapshot.config.channels?.telegram ?? {}) as { botToken?: string }).botToken).toBe(
        "tg-token-value",
      );
      expect(snapshot.config.gateway?.auth?.token).toBe("a-secret-token");
    });
  });

  it("sanitizes a config with stale keys + bad enum, preserving everything valid", async () => {
    // Models a tenant config carried across a gateway upgrade: stale top-level
    // keys the schema has since removed (`identity`, `agent`), a leftover feature
    // flag, and an enum that tightened.
    const corrupted = {
      ...REAL_CONFIG,
      identity: { name: "Samantha", emoji: "🦥" },
      agent: { workspace: "~/.openclaw/workspace" },
      staleFeatureFlagFromOldVersion: true,
      channels: {
        ...REAL_CONFIG.channels,
        whatsapp: {
          ...REAL_CONFIG.channels.whatsapp,
          dmPolicy: "not-a-real-policy",
        },
      },
    };
    await withTempHomeConfig(corrupted, async () => {
      const snapshot = await readGatewayBootConfigSnapshot();
      expect(snapshot.valid).toBe(true);
      expect(snapshot.sanitized).toBe(true);
      expect(snapshot.droppedPaths).toEqual(
        expect.arrayContaining([
          "identity",
          "agent",
          "staleFeatureFlagFromOldVersion",
          "channels.whatsapp.dmPolicy",
        ]),
      );
      // The bad value is gone...
      expect(
        (snapshot.config as { staleFeatureFlagFromOldVersion?: unknown })
          .staleFeatureFlagFromOldVersion,
      ).toBeUndefined();
      expect(snapshot.config.channels?.whatsapp?.dmPolicy).not.toBe("not-a-real-policy");
      // ...but every valid field survives, including the security allowlist.
      expect(snapshot.config.channels?.whatsapp?.allowFrom).toEqual(["+15555550123"]);
      expect(((snapshot.config.channels?.telegram ?? {}) as { botToken?: string }).botToken).toBe(
        "tg-token-value",
      );
      expect(snapshot.config.gateway?.auth?.token).toBe("a-secret-token");
    });
  });

  it("boots degraded after dropping a model row with missing required fields", async () => {
    const validModel = {
      id: "gpt-5.5",
      name: "gpt-5.5",
      api: "openai-codex-responses",
      reasoning: true,
      input: ["text"],
      contextWindow: 240_000,
      maxTokens: 128_000,
    };
    await withTempHomeConfig(
      {
        models: {
          providers: {
            "openai-codex": {
              baseUrl: "https://chatgpt.com/backend-api/codex",
              models: [
                validModel,
                {
                  api: "openai-codex-responses",
                  reasoning: true,
                  input: ["text"],
                  contextWindow: 240_000,
                  maxTokens: 128_000,
                },
              ],
            },
          },
        },
      },
      async () => {
        const snapshot = await readGatewayBootConfigSnapshot();

        expect(snapshot.valid).toBe(true);
        expect(snapshot.sanitized).toBe(true);
        expect(snapshot.droppedPaths).toEqual(["models.providers.openai-codex.models.1"]);
        expect(snapshot.config.models?.providers?.["openai-codex"]?.models).toHaveLength(1);
        expect(snapshot.config.models?.providers?.["openai-codex"]?.models?.[0]).toMatchObject(
          validModel,
        );
      },
    );
  });

  it("boots degraded on an installs record missing its required source (F1, 1.1 matrix)", async () => {
    // vr11-c2-boot1-attempt1 (2026-09-02): a `{version}`-only installs record
    // -- written before `source` became required -- made the whole config
    // unsalvageable, so `gateway-cli/run.ts` died at loadConfig() BEFORE the
    // reconcile that scrubs the record. The boot read must salvage it by
    // dropping the enclosing record, and the run.ts:223-227 contract (pin the
    // sanitized snapshot, then loadConfig() proceeds) must hold.
    await withTempHomeConfig(
      {
        ...REAL_CONFIG,
        plugins: { installs: { "team-orchestration": { version: "0.3.171" } } },
      },
      async () => {
        const snapshot = await readGatewayBootConfigSnapshot();
        expect(snapshot.valid).toBe(true);
        expect(snapshot.sanitized).toBe(true);
        expect(snapshot.droppedPaths).toEqual(["plugins.installs.team-orchestration"]);
        expect(snapshot.config.plugins?.installs?.["team-orchestration"]).toBeUndefined();
        // Everything valid survives, the security fields included.
        expect(snapshot.config.gateway?.auth?.token).toBe("a-secret-token");
        // The gateway CLI's own sequence: pin the sanitized snapshot, then the
        // strict loader returns it instead of dying.
        setRuntimeConfigSnapshot(snapshot.config, snapshot.config);
        expect(loadConfig().gateway?.auth?.token).toBe("a-secret-token");
      },
    );
  });

  it("keeps loadConfig() fail-closed for the same invalid config (sanitize is boot-only)", async () => {
    const corrupted = { ...REAL_CONFIG, brokenKey: true };
    await withTempHomeConfig(corrupted, async () => {
      // Boot read salvages it...
      const snapshot = await readGatewayBootConfigSnapshot();
      expect(snapshot.sanitized).toBe(true);
      // ...but the strict runtime loader still throws (no silent permissive boot
      // through the normal config path).
      clearConfigCache();
      clearRuntimeConfigSnapshot();
      let thrown: unknown;
      try {
        loadConfig();
      } catch (err) {
        thrown = err;
      }
      expect((thrown as { code?: string } | undefined)?.code).toBe("INVALID_CONFIG");
    });
  });

  it("honors the kill switch and stays fatal when sanitize is disabled", async () => {
    process.env.OPENCLAW_DISABLE_BOOT_CONFIG_SANITIZE = "1";
    const corrupted = { ...REAL_CONFIG, brokenKey: true };
    await withTempHomeConfig(corrupted, async () => {
      const snapshot = await readGatewayBootConfigSnapshot();
      expect(snapshot.valid).toBe(false);
      expect(snapshot.sanitized).toBeFalsy();
    });
  });

  it("does NOT sanitize an unparseable config (stays fatal)", async () => {
    await withTempHomeConfig({}, async ({ home }) => {
      // Overwrite with malformed JSON5 that cannot be parsed.
      await writeMalformed(home);
      clearConfigSnapshotCache();
      const snapshot = await readGatewayBootConfigSnapshot();
      expect(snapshot.valid).toBe(false);
      expect(snapshot.sanitized).toBeFalsy();
    });
  });

  it.skipIf(incidentConfig === null)(
    "boots on the real incident config (validates clean or sanitizes, never bricks)",
    async () => {
      await withTempHomeConfig(incidentConfig as Record<string, unknown>, async () => {
        const snapshot = await readGatewayBootConfigSnapshot();
        // Whatever schema drift the version jump introduced, the boot read must
        // yield a usable (valid) config -- never a hard fail.
        expect(snapshot.valid).toBe(true);
        if (snapshot.sanitized) {
          expect(snapshot.droppedPaths?.length ?? 0).toBeGreaterThan(0);
        }
        // The Telegram channel survives into the boot config; its bot-token ref
        // is resolved later by the secrets runtime (covered in the secrets suite).
        expect(snapshot.config.channels?.telegram?.enabled).toBe(true);
      });
    },
  );

  it("treats a missing config as valid defaults, not degraded", async () => {
    await withTempHomeConfig(REAL_CONFIG, async ({ configPath }) => {
      await fs.rm(configPath, { force: true });
      clearConfigSnapshotCache();
      const snapshot = await readGatewayBootConfigSnapshot();
      expect(snapshot.exists).toBe(false);
      expect(snapshot.valid).toBe(true);
      expect(snapshot.sanitized).toBeFalsy();
    });
  });
});

async function writeMalformed(home: string): Promise<void> {
  const path = await writeOpenClawConfig(home, {});
  await fs.writeFile(path, "{ this is : not valid json5 ,,, ", "utf-8");
}
