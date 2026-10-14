import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { StaticVaultKeyProvider } from "../key-provider.js";
import { closeVaultRuntimeForTests, getVaultService, setVaultRuntimeOptionsForTests } from "../runtime.js";
import type { VaultAuthorizationContext } from "../types.js";
import {
  cutoverPlayerOneConfigMigration,
  importPlayerOneConfigMigration,
  scanPlayerOneConfigMigration,
} from "./config.js";

process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "migration-test",
  consumer: "migration-test",
  purpose: "migrate config credential",
  operator: true,
};

describe("Player One config vault migration", () => {
  let root: string;
  let configPath: string;
  let previousStateDir: string | undefined;
  let previousConfigPath: string | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-config-migration-"));
    configPath = path.join(root, "1p.json");
    previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
    previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    process.env.PLAYER_ONE_STATE_DIR = root;
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    setVaultRuntimeOptionsForTests({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-v1",
        keys: { "test-v1": Buffer.alloc(32, 4) },
        protection: "memory",
      }),
    });
  });

  afterEach(() => {
    closeVaultRuntimeForTests();
    if (previousStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
    }
    if (previousConfigPath === undefined) {
      delete process.env.PLAYER_ONE_CONFIG_PATH;
    } else {
      process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("imports, grants, and atomically replaces plaintext config values with native refs", async () => {
    const secret = "config-only-example-secret";
    const config = { talk: { apiKey: secret } } as PlayerOneConfig;
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    const service = await getVaultService();

    const scan = await scanPlayerOneConfigMigration({ service, context: operator, config });
    expect(scan.candidates).toEqual([expect.objectContaining({ sourceName: "talk.apiKey", status: "ready" })]);
    expect(JSON.stringify(scan)).not.toContain(secret);

    const imported = await importPlayerOneConfigMigration({ service, context: operator, config });
    expect(imported.records[0]).toEqual(expect.objectContaining({ status: "imported" }));
    const itemId = imported.records[0].ref?.id;
    expect(itemId).toBeTruthy();
    expect(await service.listItemGrants(operator, itemId!)).toEqual(
      expect.arrayContaining([expect.objectContaining({ principalType: "integration", principalId: "voice:default" })]),
    );

    const cutover = await cutoverPlayerOneConfigMigration({
      service,
      context: operator,
      config,
      env: process.env,
    });
    expect(cutover.applied).toEqual(expect.objectContaining({ mode: "write", changed: true }));
    const written = JSON.parse(fs.readFileSync(configPath, "utf8")) as PlayerOneConfig;
    expect(written.talk?.apiKey).toEqual({ source: "vault", provider: "player-one", id: itemId });
    expect(fs.readFileSync(configPath, "utf8")).not.toContain(secret);
  });

  it("finds a value an older build imported under its own source id, instead of importing it twice (ruling 45)", async () => {
    const secret = "config-imported-by-an-older-build"; // secret-scan-ok
    const config = { talk: { apiKey: secret } } as PlayerOneConfig;
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    const service = await getVaultService();
    // Filed as the build before the rename filed it, with no exposure stamped.
    const old = await service.createItem(operator, {
      metadata: {
        kind: "api-key",
        title: "talk.apiKey",
        tags: ["migration"],
        aliases: ["talk.apiKey"],
        provenance: {
          sourceType: "openclaw-config",
          sourceId: "openclaw-config:talk.apiKey",
          sourceName: "talk.apiKey",
          consumers: ["voice:default"],
        },
      },
      material: Buffer.from(secret, "utf8"),
    });
    // The old source type still reads as a legacy import.
    expect(old.metadata.exposure).toBe("legacy-exposed");

    const scan = await scanPlayerOneConfigMigration({ service, context: operator, config });
    expect(scan.candidates).toEqual([
      expect.objectContaining({
        sourceId: "player-one-config:talk.apiKey",
        sourceName: "talk.apiKey",
        status: "already-imported",
      }),
    ]);
    expect(JSON.stringify(scan)).not.toContain("openclaw-config");

    const imported = await importPlayerOneConfigMigration({ service, context: operator, config });
    expect(imported.records).toEqual([
      expect.objectContaining({
        status: "already-imported",
        ref: { source: "vault", provider: "player-one", id: old.id },
      }),
    ]);
    expect((await service.findItemsWithMaterial(operator, Buffer.from(secret, "utf8"))).map((item) => item.id)).toEqual(
      [old.id],
    );

    // The item now carries the new source id too, so the next run finds it directly.
    expect((await service.findImportedItem(operator, "player-one-config:talk.apiKey"))?.id).toBe(old.id);
    const again = await importPlayerOneConfigMigration({ service, context: operator, config });
    expect(again.records).toEqual([expect.objectContaining({ status: "already-imported" })]);
    expect(await service.findItemsWithMaterial(operator, Buffer.from(secret, "utf8"))).toHaveLength(1);
  });

  it("ignores empty optional credential fields without review noise", async () => {
    const config = { talk: { apiKey: "" } } as PlayerOneConfig;
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    const service = await getVaultService();

    const scan = await scanPlayerOneConfigMigration({ service, context: operator, config });

    expect(scan.candidates).toEqual([]);
    expect(scan.unknown).toEqual([]);
    expect(scan.summary.reviewRequired).toBe(0);
  });

  it("keeps oversized credential fields marked for review", async () => {
    const config = { talk: { apiKey: "x".repeat(1024 * 1024 + 1) } } as PlayerOneConfig;
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    const service = await getVaultService();

    const scan = await scanPlayerOneConfigMigration({ service, context: operator, config });

    expect(scan.candidates).toEqual([]);
    expect(scan.unknown).toEqual([
      expect.objectContaining({
        sourceName: "talk.apiKey",
        status: "review-required",
      }),
    ]);
    expect(scan.summary.reviewRequired).toBe(1);
  });

  it("migrates secret-like skill env values without treating ordinary env settings as secrets", async () => {
    const secret = "notion-config-secret"; // secret-scan-ok
    const config = {
      skills: {
        entries: {
          notion: {
            env: {
              NOTION_API_KEY: secret,
              NOTION_REGION: "eu",
            },
          },
        },
      },
    } as PlayerOneConfig;
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    const service = await getVaultService();

    const scan = await scanPlayerOneConfigMigration({ service, context: operator, config });
    expect(scan.candidates).toEqual([
      expect.objectContaining({
        sourceName: "skills.entries.notion.env.NOTION_API_KEY",
        status: "ready",
      }),
    ]);
    expect(JSON.stringify(scan)).not.toContain(secret);

    const cutover = await cutoverPlayerOneConfigMigration({
      service,
      context: operator,
      config,
      env: process.env,
    });
    const itemId = cutover.imported.records[0]?.ref?.id;
    expect(itemId).toBeTruthy();
    expect(await service.listItemGrants(operator, itemId!)).toEqual(
      expect.arrayContaining([expect.objectContaining({ principalType: "integration", principalId: "skill:notion" })]),
    );
    const written = JSON.parse(fs.readFileSync(configPath, "utf8")) as PlayerOneConfig;
    expect(written.skills?.entries?.notion?.env?.NOTION_API_KEY).toEqual({
      source: "vault",
      provider: "player-one",
      id: itemId,
    });
    expect(written.skills?.entries?.notion?.env?.NOTION_REGION).toBe("eu");
    expect(fs.readFileSync(configPath, "utf8")).not.toContain(secret);
  });

  it("migrates the shared HTTP hook token and grants the hook integration use access", async () => {
    const secret = "shared-hook-migration-secret"; // secret-scan-ok
    const config = { hooks: { enabled: true, token: secret } } as PlayerOneConfig;
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    const service = await getVaultService();

    const cutover = await cutoverPlayerOneConfigMigration({
      service,
      context: operator,
      config,
      env: process.env,
    });
    const itemId = cutover.imported.records[0]?.ref?.id;
    expect(itemId).toBeTruthy();
    expect(await service.listItemGrants(operator, itemId!)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          principalType: "integration",
          principalId: "hooks",
          actions: ["use"],
        }),
      ]),
    );
    const written = JSON.parse(fs.readFileSync(configPath, "utf8")) as PlayerOneConfig;
    expect(written.hooks?.token).toEqual({ source: "vault", provider: "player-one", id: itemId });
    expect(fs.readFileSync(configPath, "utf8")).not.toContain(secret);
  });

  it("resolves a legacy memory environment marker before storing it", async () => {
    const secret = "legacy-memory-provider-secret"; // secret-scan-ok
    const config = {
      agents: {
        defaults: {
          memorySearch: {
            provider: "gemini",
            remote: { apiKey: "GEMINI_API_KEY" }, // secret-scan-ok
          },
        },
      },
    } as PlayerOneConfig;
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    const service = await getVaultService();

    const cutover = await cutoverPlayerOneConfigMigration({
      service,
      context: operator,
      config,
      env: { ...process.env, GEMINI_API_KEY: secret },
    });
    const itemId = cutover.imported.records[0]?.ref?.id;
    expect(itemId).toBeTruthy();
    await expect(
      service.resolveForIntegration(
        {
          principalType: "integration",
          principalId: "memory-search",
          consumer: "memory-search",
          purpose: "test migrated memory key",
        },
        itemId!,
      ),
    ).resolves.toEqual(Buffer.from(secret));
    const written = JSON.parse(fs.readFileSync(configPath, "utf8")) as PlayerOneConfig;
    expect(written.agents?.defaults?.memorySearch?.remote?.apiKey).toEqual({
      source: "vault",
      provider: "player-one",
      id: itemId,
    });
  });

  it("fails closed when the resolved config file is not the scanned config", async () => {
    const scannedSecret = "scanned-config-secret"; // secret-scan-ok
    const liveSecret = "unrelated-live-secret"; // secret-scan-ok
    const config = { talk: { apiKey: scannedSecret } } as PlayerOneConfig; // secret-scan-ok
    const liveConfig = {
      messages: { tts: { openai: { apiKey: liveSecret } } },
    } as PlayerOneConfig;
    fs.writeFileSync(configPath, `${JSON.stringify(liveConfig, null, 2)}\n`, { mode: 0o600 });
    const service = await getVaultService();

    await expect(
      cutoverPlayerOneConfigMigration({
        service,
        context: operator,
        config,
        env: process.env,
      }),
    ).rejects.toThrow("Secrets apply source changed at talk.apiKey; re-scan before cutover.");

    expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toEqual(liveConfig);
  });

  it("fails closed when a target changes between discovery and cutover", async () => {
    const scannedSecret = "stale-config-secret"; // secret-scan-ok
    const replacementSecret = "replacement-config-secret"; // secret-scan-ok
    const config = { talk: { apiKey: scannedSecret } } as PlayerOneConfig; // secret-scan-ok
    const changedConfig = { talk: { apiKey: replacementSecret } } as PlayerOneConfig; // secret-scan-ok
    fs.writeFileSync(configPath, `${JSON.stringify(changedConfig, null, 2)}\n`, { mode: 0o600 });
    const service = await getVaultService();

    await expect(
      cutoverPlayerOneConfigMigration({
        service,
        context: operator,
        config,
        env: process.env,
      }),
    ).rejects.toThrow("Secrets apply source changed at talk.apiKey; re-scan before cutover.");

    expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toEqual(changedConfig);
  });
});
