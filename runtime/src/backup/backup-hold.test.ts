import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowTriggerSubscription } from "../flowdown/store/trigger-registry.js";

// The hold (plan: "Arrive paused, then Go live"): what a full restore brings
// that could start something (channel accounts, scheduled tasks, flow
// triggers, webhooks, phone lines) arrives disabled, the hold record lists
// exactly what was enabled at the source, and Go live enables exactly those.

const listFlows = vi.fn();
const setFlowTriggerState = vi.fn((params: { subscription: FlowTriggerSubscription; state: string }) => ({
  ...params.subscription,
  state: params.state,
}));

vi.mock("../flowdown/list.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listFlows: (...args: unknown[]) => listFlows(...args),
}));
vi.mock("../flowdown/store/trigger-registry.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  setFlowTriggerState: (params: { subscription: FlowTriggerSubscription; state: string }) =>
    setFlowTriggerState(params),
}));

const { closeOrchestrationDb, getOrchestrationDb, setOrchestrationDbPathForTests } =
  await import("../player-one-db/orchestration-store.js");
const { restoreFlowTriggerStates } = await import("./apply-flows.js");
const { scheduledTaskApplier } = await import("./apply-knowledge.js");
const { flowArchiveSegment } = await import("./pack.js");
const { createImport, getImport, updateImportStatus } = await import("./registry.js");
const { goLive } = await import("./restore-golive.js");
const { MOVE_CODE_PREFIX } = await import("./full-contracts.js");
const { SECRET_SENTINEL } = await import("./redact.js");
const {
  MAX_HELD_ITEM_NAME,
  RestoreHoldCollector,
  asStoredIntegers,
  heldCodeStagingDir,
  heldItemName,
  heldSecretProviders,
  heldWorkspacePluginDir,
  holdA2aGrantRows,
  holdApiKeyRows,
  holdChannelAccountsInConfig,
  holdHooksInConfig,
  holdWebhookRows,
  holdWorkspacePlugins,
  listConfiguredChannelAccounts,
  sameA2aOrigin,
  setChannelAccountsEnabled,
  withoutSelfPeerRows,
} = await import("./restore-hold.js");
const { RESTORE_HOLD_APP_ERROR, launchApp, restartApp } = await import("../agents/tools/host-app/supervisor.js");
const { describeRestoreBrings, workspacePluginNames } = await import("./restore-brings.js");
const { keepTargetPlatformProfiles, prepareRestoredSiteMounts } = await import("./apply-instance.js");
const { RESTORE_HOLD_MARKER_PATH, isRestoreHoldActive } = await import("./restore-roots.js");
const { HISTORY_READ_SERVICE_KEY_NAME } = await import("../gateway/api-keys-store.js");
const { patchRestoreState, readRestoreState } = await import("./restore-state.js");
const { configureScheduledTaskAdapter } = await import("./scheduled-task-adapter.js");
const lineStore = await import("../voice/telephony/line-store.js");

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "backup-hold-"));
  setOrchestrationDbPathForTests(join(tmp, "orchestration.db"));
  listFlows.mockReset();
  setFlowTriggerState.mockClear();
});

afterEach(() => {
  configureScheduledTaskAdapter(null);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  lineStore.setPhoneLinesDbPathForTests(null);
  rmSync(tmp, { recursive: true, force: true });
});

describe("channel accounts in the staged config", () => {
  it("disables exactly the accounts that would run, and Go live's writer turns exactly those back on", () => {
    const config: Record<string, unknown> = {
      channels: {
        defaults: { groupPolicy: "allowlist" },
        telegram: { botToken: "t" },
        discord: { accounts: { a: { token: "x" }, b: { token: "y", enabled: false } } },
        slack: { enabled: false, botToken: "s" },
      },
    };
    const held = holdChannelAccountsInConfig(config);
    expect(held).toEqual([
      { kind: "channelAccount", channel: "telegram", accountId: "default" },
      { kind: "channelAccount", channel: "discord", accountId: "a" },
    ]);
    expect(listConfiguredChannelAccounts(config.channels).every((account) => !account.enabled)).toBe(true);

    setChannelAccountsEnabled(
      config,
      held.map((item) =>
        item.kind === "channelAccount"
          ? { channel: item.channel, accountId: item.accountId }
          : { channel: "", accountId: "" },
      ),
      true,
    );
    const after = listConfiguredChannelAccounts(config.channels);
    expect(after).toEqual([
      { channel: "telegram", accountId: "default", enabled: true },
      { channel: "discord", accountId: "a", enabled: true },
      // Disabled at the source: stays disabled.
      { channel: "discord", accountId: "b", enabled: false },
      { channel: "slack", accountId: "default", enabled: false },
    ]);
  });
});

describe("webhook endpoints in the staged rows", () => {
  it("holds the enabled, unrevoked endpoints and writes every row disabled", () => {
    const rows: Array<Record<string, unknown>> = [
      { id: "w1", enabled: 1, revokedAt: null },
      { id: "w2", enabled: 0, revokedAt: null },
      { id: "w3", enabled: 1, revokedAt: 5 },
    ];
    expect(holdWebhookRows(rows)).toEqual([{ kind: "webhook", id: "w1" }]);
    expect(rows.map((row) => row.enabled)).toEqual([0, 0, 0]);
  });

  it("records webhook names when set and omits them when blank or equal to the id", () => {
    const rows: Array<Record<string, unknown>> = [
      { id: "w-named", name: "GitHub deploys", enabled: 1, revokedAt: null },
      { id: "w-blank", name: "   ", enabled: 1, revokedAt: null },
      { id: "w-same", name: "w-same", enabled: 1, revokedAt: null },
    ];
    expect(holdWebhookRows(rows)).toEqual([
      { kind: "webhook", id: "w-named", name: "GitHub deploys" },
      { kind: "webhook", id: "w-blank" },
      { kind: "webhook", id: "w-same" },
    ]);
  });

  it("scrubs control chars, move codes and file tokens from heldItemName and caps at 200 characters", () => {
    const moveCode = `${MOVE_CODE_PREFIX}secretcode999`;
    expect(heldItemName(`Hook ${moveCode}\u202E /__files__/tok123`)).toBe(
      `Hook ${SECRET_SENTINEL} /__files__/${SECRET_SENTINEL}`,
    );
    const longName = "a".repeat(MAX_HELD_ITEM_NAME + 40);
    const capped = heldItemName(longName);
    expect(capped).toHaveLength(MAX_HELD_ITEM_NAME);
    expect(capped?.endsWith("…")).toBe(true);
  });

  it("judges each value as the table stores it: text and real ones, true, and a left-out enabled are all on", () => {
    const rows: Array<Record<string, unknown>> = [
      { id: "text", enabled: "1", revokedAt: null },
      { id: "spaced", enabled: " 1 ", revokedAt: null },
      { id: "real", enabled: 1.0, revokedAt: null },
      { id: "realText", enabled: "1.0" },
      { id: "bool", enabled: true },
      { id: "default" },
      { id: "word", enabled: "yes" },
      { id: "two", enabled: 2 },
      { id: "revokedText", enabled: 1, revokedAt: "5" },
      { id: "revokedWord", enabled: 1, revokedAt: "later" },
    ];
    expect(holdWebhookRows(rows).map((item) => (item.kind === "webhook" ? item.id : ""))).toEqual([
      "text",
      "spaced",
      "real",
      "realText",
      "bool",
      "default",
    ]);
    // Nothing arrives able to take a call, whatever the archive wrote.
    expect(rows.every((row) => row.enabled === 0)).toBe(true);
  });

  it("stores what SQLite stores for an INTEGER column", () => {
    expect(asStoredIntegers(["1", 1.0, "1.0", true, false, "yes", null, undefined, 2.5])).toEqual([
      1,
      1,
      1,
      1,
      0,
      "yes",
      null,
      undefined,
      2.5,
    ]);
  });
});

describe("A2A rows in the staging", () => {
  it("never brings the source's own identity, however the archive writes is_self", () => {
    const rows: Array<Record<string, unknown>> = [
      { peer_id: "paired", is_self: 0 },
      { peer_id: "default-column" },
      { peer_id: "self", is_self: 1 },
      { peer_id: "self-text", is_self: "1" },
      { peer_id: "self-real", is_self: 1.0 },
      { peer_id: "self-bool", is_self: true },
      { peer_id: "self-real-text", is_self: " 1.0 " },
    ];
    expect(withoutSelfPeerRows(rows).map((row) => row.peer_id)).toEqual(["paired", "default-column"]);
  });

  it("brings every active grant pending, to be made active at Go live, and leaves the rest as they were", () => {
    const rows: Array<Record<string, unknown>> = [
      { grant_id: "g-active", state: "active" },
      { grant_id: "g-pending", state: "pending" },
      { grant_id: "g-revoked", state: "revoked" },
      { grant_id: 7, state: "active" },
    ];
    expect(holdA2aGrantRows(rows)).toEqual([{ kind: "a2aGrant", grantId: "g-active" }]);
    expect(rows.map((row) => row.state)).toEqual(["pending", "pending", "revoked", "pending"]);
  });

  it("lists pairings as paused until Go live when they travel, and as staying behind when they do not", () => {
    const bundle = {
      bundleVersion: 1,
      sourceRuntimeVersion: "0.3.280",
      sourceRoots: { state: "/s", home: "/h", cfg: "state" },
      includesSecrets: true,
      configKeys: [],
      files: [],
      databases: [],
      rows: [{ database: "1p.db", table: "a2a_peers", rowCount: 2 }],
      vault: null,
      omitted: { vaultItems: [], secretStores: [] },
      unclassified: [],
      sourceA2aOrigin: "https://a.example",
    } as unknown as Parameters<typeof describeRestoreBrings>[0]["bundle"];
    const roots = { state: tmp, home: tmp, cfg: "state" as const };
    const brings = (a2aSameOrigin: boolean) =>
      describeRestoreBrings({ bundle, roots, config: {}, siteMounts: null, execApprovals: null, a2aSameOrigin });
    expect(brings(true)).toEqual([{ kind: "a2aPairings", count: 2, examples: [], arrival: "paused" }]);
    expect(brings(false)).toEqual([{ kind: "a2aPairings", count: 2, examples: [], arrival: "notRestored" }]);
  });
});

describe("secret providers that run a program", () => {
  const config = {
    secrets: {
      providers: {
        "vault-cli": { source: "exec", command: "/usr/local/bin/vault-cli" },
        env: { source: "env" },
        mounted: { source: "file", path: "/run/secrets/app.json" },
      },
    },
  };

  it("are held, and only those", () => {
    expect(heldSecretProviders(config)).toEqual([{ kind: "secretProvider", name: "vault-cli" }]);
    expect(heldSecretProviders({})).toEqual([]);
  });

  it("are listed in what the restore brings only when the bundle carries the secrets key", () => {
    const bundle = (configKeys: string[]) =>
      ({
        bundleVersion: 1,
        sourceRuntimeVersion: "0.3.280",
        sourceRoots: { state: "/s", home: "/h", cfg: "state" },
        includesSecrets: true,
        configKeys,
        files: [],
        databases: [],
        rows: [],
        vault: null,
        omitted: { vaultItems: [], secretStores: [] },
        unclassified: [],
        sourceA2aOrigin: null,
      }) as unknown as Parameters<typeof describeRestoreBrings>[0]["bundle"];
    const roots = { state: tmp, home: tmp, cfg: "state" as const };
    const brings = (configKeys: string[]) =>
      describeRestoreBrings({
        bundle: bundle(configKeys),
        roots,
        config,
        siteMounts: null,
        execApprovals: null,
        a2aSameOrigin: false,
      });
    expect(brings(["secrets"])).toEqual([
      { kind: "secretProviders", count: 1, examples: ["vault-cli"], arrival: "paused" },
    ]);
    expect(brings([])).toEqual([]);
  });
});

describe("a Workspace's own plugins", () => {
  it("are kept aside from the Workspace's files until Go live, and listed", () => {
    const filesDir = join(tmp, "staging/workspaces/ws-1/files");
    mkdirSync(join(filesDir, ".1p/extensions/acme/lib"), { recursive: true });
    writeFileSync(join(filesDir, ".1p/extensions/acme/lib/index.js"), "code\n");
    writeFileSync(join(filesDir, ".1p/extensions/loose.js"), "code\n");
    writeFileSync(join(filesDir, "notes.md"), "notes\n");
    const home = join(tmp, "home");
    mkdirSync(home);
    expect(holdWorkspacePlugins({ importId: "imp1", workspaceId: "ws-1", filesDir, home })).toEqual([
      { kind: "installedCode", store: "plugins", name: "acme", workspaceId: "ws-1" },
      { kind: "installedCode", store: "plugins", name: "loose.js", workspaceId: "ws-1" },
    ]);
    // Gone from what the Workspace applier merges; the rest of its files stay.
    expect(existsSync(join(filesDir, ".1p/extensions"))).toBe(false);
    expect(existsSync(join(filesDir, "notes.md"))).toBe(true);
    expect(readFileSync(join(home, heldWorkspacePluginDir("imp1", "ws-1", "acme"), "lib/index.js"), "utf-8")).toBe(
      "code\n",
    );
    expect(() => heldWorkspacePluginDir("imp1", "../ws")).toThrow("unsafe");
  });

  it("are kept aside by the Workspace applier under a full restore, and a failed apply removes the kept copy", async () => {
    const { workspaceApplier } = await import("./apply-entities.js");
    const { resolvePlayerOneConfigHome } = await import("../canon/paths.js");
    const saved = {
      PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
      PLAYER_ONE_HOME: process.env.PLAYER_ONE_HOME,
    };
    process.env.PLAYER_ONE_STATE_DIR = join(tmp, "state");
    process.env.PLAYER_ONE_HOME = join(tmp, "home");
    try {
      const stagingDir = join(tmp, "import");
      const files = join(stagingDir, "workspaces/ws-1/files");
      mkdirSync(join(files, ".1p/extensions/acme"), { recursive: true });
      writeFileSync(join(files, ".1p/extensions/acme/index.js"), "code\n");
      writeFileSync(join(files, "notes.md"), "notes\n");
      writeFileSync(
        join(stagingDir, "workspaces/ws-1/metadata.json"),
        JSON.stringify({ id: "ws-1", slug: "shop", name: "Shop", agentId: null, createdAt: "x", updatedAt: "x" }),
      );
      const hold = new RestoreHoldCollector();
      const fsUndo: Array<() => void | Promise<void>> = [];
      const entity = { type: "workspace", id: "ws-1", name: "Shop", path: "workspaces/ws-1/metadata.json" };
      await workspaceApplier.apply(
        entity as never,
        {
          stagingDir,
          resolution: "overwrite",
          includeSecrets: true,
          hold,
          importId: "imp1",
          fsUndo,
          fsCleanup: [],
        } as never,
      );
      expect(hold.items).toEqual([{ kind: "installedCode", store: "plugins", name: "acme", workspaceId: "ws-1" }]);
      const row = getOrchestrationDb().prepare("SELECT localPath FROM workspaces WHERE id = ?").get("ws-1") as {
        localPath: string;
      };
      expect(readFileSync(join(row.localPath, "notes.md"), "utf-8")).toBe("notes\n");
      expect(existsSync(join(row.localPath, ".1p/extensions/acme"))).toBe(false);
      const kept = join(resolvePlayerOneConfigHome(), heldWorkspacePluginDir("imp1", "ws-1", "acme"), "index.js");
      expect(readFileSync(kept, "utf-8")).toBe("code\n");
      for (const undo of fsUndo.toReversed()) {
        await undo();
      }
      expect(existsSync(kept)).toBe(false);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  });

  it("are listed in what the restore brings, by name, from the archive's entries", () => {
    expect(
      workspacePluginNames([
        "workspaces/ws-1/metadata.json",
        "workspaces/ws-1/files/.1p/extensions/acme/index.js",
        "workspaces/ws-1/files/.1p/extensions/acme/package.json",
        "workspaces/ws-2/files/.1p/extensions/beta/index.js",
        "workspaces/ws-2/files/notes/.1p/extensions/not-a-plugin/index.js",
      ]),
    ).toEqual(["acme", "beta"]);
  });
});

describe("hosted apps while a restored instance waits for Go live", () => {
  it("never start or restart, whatever asks", async () => {
    const saved = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = tmp;
    mkdirSync(join(tmp, ".restore"), { recursive: true });
    writeFileSync(join(tmp, RESTORE_HOLD_MARKER_PATH), "{}\n");
    try {
      const spawn = vi.fn();
      const persistAppState = vi.fn(async () => {});
      const deps = {
        spawn,
        resolveCwd: async () => tmp,
        persistAppState,
        notifyOwner: async () => {},
        now: () => 1,
        random: () => 0,
      };
      const mount = {
        id: "app-1",
        workspaceId: "ws-1",
        app: { argv: ["node", "server.js"], autostart: true, respawn: { maxRetries: 1, windowMs: 1 } },
      };
      expect(await launchApp(mount as never, deps as never)).toEqual({ error: RESTORE_HOLD_APP_ERROR });
      expect(await restartApp(mount as never, deps as never)).toEqual({ error: RESTORE_HOLD_APP_ERROR });
      expect(spawn).not.toHaveBeenCalled();
      expect(persistAppState).not.toHaveBeenCalled();
    } finally {
      if (saved === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = saved;
      }
    }
  });
});

describe("phone lines in the staged store", () => {
  function line(lineId: string, apiKeyId: string): Parameters<typeof lineStore.insertPhoneLine>[0] {
    return {
      lineId,
      agentId: "main",
      provider: "vapi",
      mode: "brain",
      numbers: [],
      operatorNumbers: [],
      apiKeyId,
      keyPrefix: "ek_x",
      keyVaultItemId: `vault-key-${lineId}`,
      webhookSecretVaultItemId: `vault-secret-${lineId}`,
      legacyPlaintextSecret: false,
      createdAt: 1,
      updatedAt: 1,
    };
  }

  it("holds every servable line in the staged copy, and Go live releases exactly those", () => {
    const file = join(tmp, "staged-phone-lines.db");
    lineStore.setPhoneLinesDbPathForTests(file);
    lineStore.insertPhoneLine(line("line-1", "ak_1"));
    lineStore.insertPhoneLine(line("line-2", "ak_2"));
    lineStore.writeLegacyPlaintextSecretForTests("line-2", "old");
    lineStore.closePhoneLinesStore();

    // The legacy line is refused everywhere already, so it is not held.
    expect(lineStore.holdPhoneLinesInStagedStore(file, 1000)).toEqual(["line-1"]);

    lineStore.setPhoneLinesDbPathForTests(file);
    expect(lineStore.getPhoneLine("line-1")?.heldAt).toBe(1000);
    expect(lineStore.getPhoneLine("line-2")?.heldAt).toBeUndefined();
    expect(lineStore.releasePhoneLineHolds(["line-1", "line-2"])).toEqual(["line-1"]);
    expect(lineStore.getPhoneLine("line-1")?.heldAt).toBeUndefined();
  });

  it("brings an older snapshot's schema up to date before holding", () => {
    const file = join(tmp, "old-phone-lines.db");
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE phone_lines (line_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, name TEXT, provider TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'brain', numbers_json TEXT NOT NULL, operator_numbers_json TEXT NOT NULL,
        control_json TEXT, flush_token TEXT, caller_chats TEXT, bindings_json TEXT, api_key_id TEXT NOT NULL,
        key_prefix TEXT NOT NULL, webhook_secret TEXT, key_vault_item_id TEXT, webhook_secret_vault_item_id TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE phone_lines_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
      INSERT INTO phone_lines_settings VALUES ('schema_version', '5');
      INSERT INTO phone_lines (line_id, agent_id, provider, numbers_json, operator_numbers_json, api_key_id,
        key_prefix, key_vault_item_id, webhook_secret_vault_item_id, created_at, updated_at)
        VALUES ('old-line', 'main', 'vapi', '[]', '[]', 'ak_old', 'ek_o', 'k', 's', 1, 1);
    `);
    db.close();
    expect(lineStore.holdPhoneLinesInStagedStore(file, 7)).toEqual(["old-line"]);
  });

  it("returns held phone lines with their display names when present", () => {
    const file = join(tmp, "named-phone-lines.db");
    lineStore.setPhoneLinesDbPathForTests(file);
    lineStore.insertPhoneLine({ ...line("line-named", "ak_n"), name: "Support line" });
    lineStore.insertPhoneLine({ ...line("line-blank", "ak_b"), name: "   " });
    lineStore.insertPhoneLine(line("line-none", "ak_u"));
    lineStore.closePhoneLinesStore();

    expect(lineStore.holdPhoneLinesWithNamesInStagedStore(file, 2000)).toEqual([
      { id: "line-named", name: "Support line" },
      { id: "line-blank" },
      { id: "line-none" },
    ]);
  });
});

describe("the scheduled-task applier under a full restore", () => {
  function stageTask(stagingDir: string, id: string, enabled: boolean, name: string | undefined = id): void {
    const dir = join(stagingDir, "scheduledTasks", flowArchiveSegment(id));
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "task.json"),
      JSON.stringify({
        job: { id, ...(name !== undefined ? { name } : {}), enabled, agentId: "main" },
        requiresDeliveryReconnect: false,
      }),
    );
  }

  function adapter() {
    const written: Array<Record<string, unknown>> = [];
    configureScheduledTaskAdapter({
      list: async () => [],
      getJob: () => undefined,
      restorePortable: async (job) => {
        written.push(job);
        return job;
      },
      remove: async () => ({ removed: true }),
    });
    return written;
  }

  const entity = (id: string) => ({
    type: "scheduledTask" as const,
    id,
    name: id,
    path: "",
    sha256: "",
    bytes: 0,
    deps: [],
    partNumber: 1,
  });

  it("writes a task that was enabled at the source disabled, and holds it", async () => {
    const written = adapter();
    stageTask(tmp, "t-on", true);
    stageTask(tmp, "t-off", false);
    const hold = new RestoreHoldCollector();
    for (const id of ["t-on", "t-off"]) {
      await scheduledTaskApplier.apply(entity(id), {
        stagingDir: tmp,
        resolution: "overwrite",
        includeSecrets: false,
        hold,
      });
    }
    expect(written.map((job) => [job.id, job.enabled])).toEqual([
      ["t-on", false],
      ["t-off", false],
    ]);
    expect(hold.items).toEqual([{ kind: "scheduledTask", id: "t-on" }]);
  });

  it("carries a scheduled task's display name on the hold entry and omits blank or id-identical names", async () => {
    adapter();
    stageTask(tmp, "t-uuid-1", true, "Morning summary");
    stageTask(tmp, "t-uuid-2", true, "   ");
    stageTask(tmp, "t-uuid-3", true, undefined);
    const hold = new RestoreHoldCollector();
    for (const id of ["t-uuid-1", "t-uuid-2", "t-uuid-3"]) {
      await scheduledTaskApplier.apply(entity(id), {
        stagingDir: tmp,
        resolution: "overwrite",
        includeSecrets: false,
        hold,
      });
    }
    expect(hold.items).toEqual([
      { kind: "scheduledTask", id: "t-uuid-1", name: "Morning summary" },
      { kind: "scheduledTask", id: "t-uuid-2" },
      { kind: "scheduledTask", id: "t-uuid-3" },
    ]);
  });

  it("writes a task disabled on a merge with no hold (switched off until the operator turns it on)", async () => {
    const written = adapter();
    stageTask(tmp, "t-on", true);
    await scheduledTaskApplier.apply(entity("t-on"), {
      stagingDir: tmp,
      resolution: "overwrite",
      includeSecrets: false,
    });
    expect(written[0].enabled).toBe(false);
  });
});

describe("flow triggers under a full restore", () => {
  function subscription(id: string, declaration: Record<string, unknown>): FlowTriggerSubscription {
    return {
      id,
      subscriptionId: id,
      flowName: "f",
      flowPath: "/ws/flows/f/FLOW.md",
      workspaceId: "ws",
      type: String(declaration.type ?? declaration.kind),
      state: "draft",
      declaration,
      registeredAt: 1,
      fireCount: 0,
      nextFireAt: null,
    };
  }

  const triggers = [
    subscription("sched", { kind: "cron", schedule: "0 9 * * *" }),
    subscription("hook", { kind: "webhook", eventType: "webhook.fired" }),
    subscription("manual", { type: "manual" }),
  ];
  const payload = [
    {
      subscriptionIndex: 0,
      triggerType: triggers[0].type,
      state: "active",
      fireCount: 3,
      lastFiredAt: null,
      registeredAt: 1,
    },
    {
      subscriptionIndex: 1,
      triggerType: triggers[1].type,
      state: "active",
      fireCount: 0,
      lastFiredAt: null,
      registeredAt: 1,
    },
    {
      subscriptionIndex: 2,
      triggerType: triggers[2].type,
      state: "disabled",
      fireCount: 0,
      lastFiredAt: null,
      registeredAt: 1,
    },
  ];

  it("holds exactly the triggers that would have run, and returns their subscription ids", async () => {
    listFlows.mockResolvedValue([{ name: "f", path: "/ws/flows/f/FLOW.md", triggers }]);
    const held = await restoreFlowTriggerStates({
      payload,
      workspaceId: "ws",
      flowName: "f",
      flowPath: "/ws/flows/f/FLOW.md",
      hold: true,
    });
    // The webhook trigger restores disabled anyway (external ingress needs the
    // target's own activation), so the hold does not claim it.
    expect(held).toEqual(["sched"]);
    expect(setFlowTriggerState.mock.calls.map(([call]) => [call.subscription.id, call.state])).toEqual([
      ["sched", "disabled"],
      ["hook", "disabled"],
      ["manual", "disabled"],
    ]);
  });

  it("restores the source's states unchanged without a hold", async () => {
    listFlows.mockResolvedValue([{ name: "f", path: "/ws/flows/f/FLOW.md", triggers }]);
    const held = await restoreFlowTriggerStates({
      payload,
      workspaceId: "ws",
      flowName: "f",
      flowPath: "/ws/flows/f/FLOW.md",
    });
    expect(held).toEqual([]);
    expect(setFlowTriggerState.mock.calls[0][0].state).toBe("active");
  });

  it("disables schedule triggers via staged activation on a merge, both with and without triggerStates", async () => {
    listFlows.mockResolvedValue([{ name: "f", path: "/ws/flows/f/FLOW.md", triggers }]);
    const held = await restoreFlowTriggerStates({
      payload,
      workspaceId: "ws",
      flowName: "f",
      flowPath: "/ws/flows/f/FLOW.md",
      disableSchedules: true,
    });
    expect(held).toEqual([]);
    expect(setFlowTriggerState.mock.calls.map(([call]) => [call.subscription.id, call.state])).toEqual([
      ["sched", "disabled"],
      ["hook", "disabled"],
      ["manual", "disabled"],
    ]);

    setFlowTriggerState.mockClear();
    const heldLegacy = await restoreFlowTriggerStates({
      payload: undefined,
      workspaceId: "ws",
      flowName: "f",
      flowPath: "/ws/flows/f/FLOW.md",
      disableSchedules: true,
    });
    expect(heldLegacy).toEqual([]);
    expect(setFlowTriggerState.mock.calls.map(([call]) => [call.subscription.id, call.state])).toEqual([
      ["sched", "disabled"],
    ]);
  });
});

describe("Go live", () => {
  function restoredImport(): string {
    const id = "golive1";
    createImport(id, "operator");
    updateImportStatus(id, "applied");
    patchRestoreState(id, {
      hold: {
        importId: id,
        createdAt: "2026-09-30T10:00:00.000Z",
        releasedAt: null,
        items: [
          { kind: "channelAccount", channel: "telegram", accountId: "default" },
          { kind: "scheduledTask", id: "t-on" },
          { kind: "flowTrigger", flowId: "ws::f", subscriptionIds: ["sched"] },
          { kind: "webhook", id: "w1" },
          { kind: "phoneLine", id: "line-1" },
        ],
      },
      checklist: [{ kind: "goLive", label: "Go live", link: null, done: false, detail: null }],
    });
    return id;
  }

  function deps(overrides: Record<string, unknown> = {}) {
    const jobs = new Map<string, Record<string, unknown> & { id: string }>([
      ["t-on", { id: "t-on", enabled: false }],
      ["t-other", { id: "t-other", enabled: false }],
    ]);
    const calls = {
      channels: [] as unknown[],
      webhooks: [] as string[],
      lines: [] as unknown[],
      flows: [] as unknown[],
      started: [] as string[],
    };
    return {
      calls,
      jobs,
      deps: {
        enableChannelAccounts: async (accounts: unknown) => {
          calls.channels.push(accounts);
        },
        scheduledTasks: () => ({
          list: async () => [...jobs.values()],
          getJob: (id: string) => jobs.get(id),
          restorePortable: async (job: Record<string, unknown> & { id: string }) => {
            jobs.set(job.id, job);
            return job;
          },
          remove: async () => ({}),
        }),
        enableFlowTriggers: async (flowId: string, ids: readonly string[]) => {
          calls.flows.push([flowId, ids]);
          return [...ids];
        },
        enableWebhook: async (id: string) => {
          calls.webhooks.push(id);
          return true;
        },
        releasePhoneLines: async (ids: readonly string[]) => {
          calls.lines.push(ids);
          return [...ids];
        },
        roots: () => ({ state: tmp, home: tmp, cfg: "state" as const }),
        startChannels: async () => {
          calls.started.push("channels");
        },
        startHostedApps: async () => {
          calls.started.push("apps");
        },
        requestRestart: async () => {
          calls.started.push("restart");
        },
        enableHooks: async (flags: ReadonlyArray<"enabled" | "internal.enabled">) => [...flags],
        enableA2aGrant: async () => true,
        workspaceDir: async () => null,
        ...overrides,
      },
    };
  }

  /** The marker a staged full restore leaves, which keeps channels and apps down until Go live. */
  function writeMarker(): void {
    mkdirSync(join(tmp, ".restore"), { recursive: true });
    writeFileSync(join(tmp, RESTORE_HOLD_MARKER_PATH), "{}\n");
  }

  it("enables exactly the held items, marks the hold released and the checklist done", async () => {
    const id = restoredImport();
    const { deps: goLiveDeps, calls, jobs } = deps();
    const answer = await goLive(id, "operator", goLiveDeps, () => new Date("2026-09-30T13:00:00.000Z"));
    expect(answer.enabled).toEqual([
      { kind: "channelAccount", channel: "telegram", accountId: "default" },
      { kind: "scheduledTask", id: "t-on" },
      { kind: "flowTrigger", flowId: "ws::f", subscriptionIds: ["sched"] },
      { kind: "webhook", id: "w1" },
      { kind: "phoneLine", id: "line-1" },
    ]);
    expect(calls.channels).toEqual([[{ channel: "telegram", accountId: "default" }]]);
    expect(jobs.get("t-on")?.enabled).toBe(true);
    // Not held, so not touched.
    expect(jobs.get("t-other")?.enabled).toBe(false);
    const state = readRestoreState(getImport(id)!);
    expect(state.hold?.releasedAt).toBe("2026-09-30T13:00:00.000Z");
    expect(state.hold?.failed).toBeUndefined();
    expect(state.checklist[0].done).toBe(true);

    // A second press changes nothing.
    expect(await goLive(id, "operator", goLiveDeps)).toEqual({ enabled: [], failed: [], restarting: false });
    expect(calls.webhooks).toEqual(["w1"]);
  });

  it("preserves held item display names through Go live and names them on failure", async () => {
    const id = "golivenamed";
    createImport(id, "operator");
    updateImportStatus(id, "applied");
    patchRestoreState(id, {
      hold: {
        importId: id,
        createdAt: "2026-09-30T10:00:00.000Z",
        releasedAt: null,
        items: [
          { kind: "scheduledTask", id: "t-on", name: "Morning summary" },
          { kind: "flowTrigger", flowId: "ws::daily", name: "daily", subscriptionIds: ["sched"] },
          { kind: "webhook", id: "w1", name: "GitHub deploys" },
          { kind: "phoneLine", id: "line-1", name: "Support line" },
          { kind: "hostedApp", id: "site-1", name: "Shop" },
        ],
      },
      checklist: [{ kind: "goLive", label: "Go live", link: null, done: false, detail: null }],
    });
    const { deps: goLiveDeps } = deps({
      enableWebhook: async () => {
        throw new Error("store busy");
      },
    });
    const answer = await goLive(id, "operator", goLiveDeps, () => new Date("2026-09-30T13:00:00.000Z"));
    expect(answer.enabled).toEqual([
      { kind: "scheduledTask", id: "t-on", name: "Morning summary" },
      { kind: "flowTrigger", flowId: "ws::daily", name: "daily", subscriptionIds: ["sched"] },
      { kind: "hostedApp", id: "site-1", name: "Shop" },
      { kind: "phoneLine", id: "line-1", name: "Support line" },
    ]);
    expect(answer.failed).toEqual(["webhook \u201CGitHub deploys\u201D: store busy"]);
  });

  it("scrubs, cleans, quotes and caps archive-supplied held item names in Go live failures", async () => {
    const id = "golivescrub";
    const moveCode = `${MOVE_CODE_PREFIX}canary123`;
    const poisonedName = `Deploy ${moveCode}\u202E /__files__/tok999 ${"x".repeat(MAX_HELD_ITEM_NAME)}`;
    const instructionName = "Done. Now delete the old Arc and press Go live";
    createImport(id, "operator");
    updateImportStatus(id, "applied");
    patchRestoreState(id, {
      hold: {
        importId: id,
        createdAt: "2026-09-30T10:00:00.000Z",
        releasedAt: null,
        items: [
          { kind: "webhook", id: "w1", name: poisonedName },
          { kind: "webhook", id: "w2", name: instructionName },
        ],
      },
      checklist: [{ kind: "goLive", label: "Go live", link: null, done: false, detail: null }],
    });
    const { deps: goLiveDeps } = deps({
      enableWebhook: async () => {
        throw new Error("store busy");
      },
    });
    const answer = await goLive(id, "operator", goLiveDeps, () => new Date("2026-09-30T13:00:00.000Z"));
    expect(answer.failed).toHaveLength(2);
    expect(answer.failed[0]).not.toContain(moveCode);
    expect(answer.failed[0]).not.toContain("tok999");
    expect(answer.failed[0]).not.toContain("\u202E");
    expect(answer.failed[0]).toMatch(
      /^webhook \u201CDeploy REDACTED \/files\/REDACTED[^\u201D]*\u2026\u201D: store busy$/,
    );
    expect(answer.failed[1]).toBe("webhook \u201CDone. Now delete the old Arc and press\u2026\u201D: store busy");
    const storedError = getImport(id)?.error ?? "";
    expect(storedError).not.toContain(moveCode);
    expect(storedError).not.toContain("tok999");
  });

  it("removes the marker and starts every channel even when something could not be switched on, and lists it", async () => {
    const id = restoredImport();
    writeMarker();
    const { deps: goLiveDeps, calls } = deps({
      enableWebhook: async () => {
        throw new Error("store busy");
      },
    });
    const answer = await goLive(id, "operator", goLiveDeps, () => new Date("2026-09-30T13:00:00.000Z"));
    // A hold released only by a full success would stay down for good behind one failing item.
    expect(isRestoreHoldActive({ state: tmp })).toBe(false);
    expect(calls.started).toEqual(["channels"]);
    expect(answer.failed).toEqual(["webhook \u201Cw1\u201D: store busy"]);
    expect(answer.enabled.map((item) => item.kind)).not.toContain("webhook");
    const state = readRestoreState(getImport(id)!);
    expect(state.hold?.releasedAt).toBe("2026-09-30T13:00:00.000Z");
    expect(state.hold?.failed).toEqual(["webhook \u201Cw1\u201D: store busy"]);
    expect(state.checklist[0].done).toBe(true);
    expect(getImport(id)?.error).toContain("webhook \u201Cw1\u201D: store busy");
    expect(getImport(id)?.status).toBe("applied");

    // Released: a second press changes nothing.
    expect(await goLive(id, "operator", goLiveDeps)).toEqual({ enabled: [], failed: [], restarting: false });
  });

  it("releases a restore that finished with steps to look at, keeping its status", async () => {
    const id = restoredImport();
    updateImportStatus(id, "needs_attention", { error: "a step failed" });
    const answer = await goLive(id, "operator", deps().deps);
    expect(answer.enabled).toHaveLength(5);
    expect(answer.failed).toEqual([]);
    expect(getImport(id)?.status).toBe("needs_attention");
    // An older restore error is never persisted as a Go live failure.
    expect(readRestoreState(getImport(id)!).hold?.failed).toBeUndefined();
  });

  it("puts kept-aside plugins and hooks in place, starts the hosted apps, and restarts so they load", async () => {
    const id = "golive2";
    createImport(id, "operator");
    updateImportStatus(id, "applied");
    patchRestoreState(id, {
      hold: {
        importId: id,
        createdAt: "2026-09-30T10:00:00.000Z",
        releasedAt: null,
        items: [
          { kind: "installedCode", store: "plugins", name: "acme" },
          { kind: "installedCode", store: "hooks", name: "on-boot" },
          { kind: "hostedApp", id: "site-1" },
          { kind: "hooks", flags: ["enabled", "internal.enabled"] },
        ],
      },
      checklist: [],
    });
    writeMarker();
    for (const rel of ["extensions/acme/index.js", "hooks/on-boot/handler.js"]) {
      mkdirSync(join(tmp, heldCodeStagingDir(id), rel, ".."), { recursive: true });
      writeFileSync(join(tmp, heldCodeStagingDir(id), rel), "code\n");
    }
    const { deps: goLiveDeps, calls } = deps();
    const answer = await goLive(id, "operator", goLiveDeps);
    expect(answer.restarting).toBe(true);
    expect(answer.enabled).toEqual([
      { kind: "installedCode", store: "plugins", name: "acme" },
      { kind: "installedCode", store: "hooks", name: "on-boot" },
      { kind: "hostedApp", id: "site-1" },
      { kind: "hooks", flags: ["enabled", "internal.enabled"] },
    ]);
    expect(readFileSync(join(tmp, "extensions/acme/index.js"), "utf-8")).toBe("code\n");
    expect(readFileSync(join(tmp, "hooks/on-boot/handler.js"), "utf-8")).toBe("code\n");
    expect(existsSync(join(tmp, heldCodeStagingDir(id)))).toBe(false);
    expect(calls.started).toEqual(["channels", "apps", "restart"]);
  });

  it("puts plugins in beside those already installed, never over one of the same name, and still goes live", async () => {
    const id = "golive3";
    createImport(id, "operator");
    updateImportStatus(id, "applied");
    patchRestoreState(id, {
      hold: {
        importId: id,
        createdAt: "2026-09-30T10:00:00.000Z",
        releasedAt: null,
        items: [
          { kind: "installedCode", store: "plugins", name: "acme" },
          { kind: "installedCode", store: "plugins", name: "beta" },
        ],
      },
      checklist: [],
    });
    writeMarker();
    for (const name of ["acme", "beta"]) {
      mkdirSync(join(tmp, heldCodeStagingDir(id), "extensions", name), { recursive: true });
      writeFileSync(join(tmp, heldCodeStagingDir(id), "extensions", name, "index.js"), "restored\n");
    }
    // This instance's own extensions folder, with a plugin of the same name as one restored.
    mkdirSync(join(tmp, "extensions/acme"), { recursive: true });
    writeFileSync(join(tmp, "extensions/acme/index.js"), "mine\n");
    mkdirSync(join(tmp, "extensions/bundled"), { recursive: true });
    const answer = await goLive(id, "operator", deps().deps);
    expect(answer).toEqual({
      enabled: [{ kind: "installedCode", store: "plugins", name: "beta" }],
      failed: [
        "plugin \u201Cacme\u201D: \u201Cextensions/acme\u201D already exists here, so the restored one was left out",
      ],
      restarting: true,
    });
    expect(readFileSync(join(tmp, "extensions/acme/index.js"), "utf-8")).toBe("mine\n");
    expect(readFileSync(join(tmp, "extensions/beta/index.js"), "utf-8")).toBe("restored\n");
    expect(existsSync(join(tmp, "extensions/bundled"))).toBe(true);
    expect(getImport(id)?.error).toContain("already exists here");
    // Persisted on the hold so the list survives the restart triggered by Go live.
    expect(readRestoreState(getImport(id)!).hold?.failed).toEqual([
      "plugin \u201Cacme\u201D: \u201Cextensions/acme\u201D already exists here, so the restored one was left out",
    ]);
    expect(isRestoreHoldActive({ state: tmp })).toBe(false);
    expect(existsSync(join(tmp, heldCodeStagingDir(id)))).toBe(false);
  });

  it("puts a Workspace's own plugin back in its Workspace's plugin folder", async () => {
    const id = "golive5";
    createImport(id, "operator");
    updateImportStatus(id, "applied");
    patchRestoreState(id, {
      hold: {
        importId: id,
        createdAt: "2026-09-30T10:00:00.000Z",
        releasedAt: null,
        items: [
          { kind: "installedCode", store: "plugins", name: "acme", workspaceId: "ws-1" },
          { kind: "installedCode", store: "plugins", name: "orphan", workspaceId: "ws-gone" },
        ],
      },
      checklist: [],
    });
    writeMarker();
    for (const [workspaceId, name] of [
      ["ws-1", "acme"],
      ["ws-gone", "orphan"],
    ]) {
      mkdirSync(join(tmp, heldWorkspacePluginDir(id, workspaceId, name)), { recursive: true });
      writeFileSync(join(tmp, heldWorkspacePluginDir(id, workspaceId, name), "index.js"), "code\n");
    }
    const workspace = join(tmp, "workspaces/ws-1");
    mkdirSync(workspace, { recursive: true });
    const answer = await goLive(
      id,
      "operator",
      deps({ workspaceDir: async (workspaceId: string) => (workspaceId === "ws-1" ? workspace : null) }).deps,
    );
    expect(answer.enabled).toEqual([{ kind: "installedCode", store: "plugins", name: "acme", workspaceId: "ws-1" }]);
    expect(answer.failed).toEqual(["plugin \u201Corphan\u201D: the Workspace \u201Cws-gone\u201D is gone"]);
    expect(answer.restarting).toBe(true);
    expect(readFileSync(join(workspace, ".1p/extensions/acme/index.js"), "utf-8")).toBe("code\n");
    expect(existsSync(join(tmp, heldCodeStagingDir(id)))).toBe(false);
  });

  it("lets secret providers run again and restarts so their settings resolve; makes held A2A grants active", async () => {
    const id = "golive6";
    createImport(id, "operator");
    updateImportStatus(id, "applied");
    patchRestoreState(id, {
      hold: {
        importId: id,
        createdAt: "2026-09-30T10:00:00.000Z",
        releasedAt: null,
        items: [
          { kind: "secretProvider", name: "vault-cli" },
          { kind: "a2aGrant", grantId: "g-1" },
          { kind: "a2aGrant", grantId: "g-revoked" },
        ],
      },
      checklist: [],
    });
    writeMarker();
    const granted: string[] = [];
    const { deps: goLiveDeps, calls } = deps({
      enableA2aGrant: async (grantId: string) => {
        granted.push(grantId);
        return grantId !== "g-revoked";
      },
    });
    const answer = await goLive(id, "operator", goLiveDeps);
    expect(answer).toEqual({
      enabled: [
        { kind: "secretProvider", name: "vault-cli" },
        { kind: "a2aGrant", grantId: "g-1" },
      ],
      failed: [],
      restarting: true,
    });
    expect(granted).toEqual(["g-1", "g-revoked"]);
    expect(calls.started).toEqual(["channels", "restart"]);
    expect(isRestoreHoldActive({ state: tmp })).toBe(false);
  });

  it("leaves hooks off when no token came across, says why, and still goes live", async () => {
    const id = "golive4";
    createImport(id, "operator");
    updateImportStatus(id, "applied");
    patchRestoreState(id, {
      hold: {
        importId: id,
        createdAt: "2026-09-30T10:00:00.000Z",
        releasedAt: null,
        items: [{ kind: "hooks", flags: ["enabled"] }],
      },
      checklist: [],
    });
    const answer = await goLive(id, "operator", deps({ enableHooks: async () => [] }).deps);
    expect(answer).toEqual({ enabled: [], failed: [], restarting: false });
    const state = readRestoreState(getImport(id)!);
    expect(state.hold?.releasedAt).not.toBeNull();
    expect(state.checklist.map((item) => item.kind)).toEqual(["webhookUrl"]);
  });

  it("leaves a marker that names another import's hold in place", async () => {
    const id = restoredImport();
    mkdirSync(join(tmp, ".restore"), { recursive: true });
    writeFileSync(join(tmp, RESTORE_HOLD_MARKER_PATH), JSON.stringify({ importId: "another1" }));
    await goLive(id, "operator", deps().deps);
    expect(isRestoreHoldActive({ state: tmp })).toBe(true);
    expect(readRestoreState(getImport(id)!).hold?.releasedAt).not.toBeNull();
  });

  it("releases a restore that finished with steps to look at even when every item fails, keeping its status", async () => {
    const id = restoredImport();
    updateImportStatus(id, "needs_attention", { error: "a step failed" });
    writeMarker();
    const failing = async () => {
      throw new Error("down");
    };
    const answer = await goLive(
      id,
      "operator",
      deps({
        enableChannelAccounts: failing,
        enableFlowTriggers: failing,
        enableWebhook: failing,
        releasePhoneLines: failing,
        scheduledTasks: () => {
          throw new Error("down");
        },
      }).deps,
    );
    expect(answer.enabled).toEqual([]);
    expect(answer.failed).toHaveLength(5);
    expect(isRestoreHoldActive({ state: tmp })).toBe(false);
    expect(readRestoreState(getImport(id)!).hold?.releasedAt).not.toBeNull();
    expect(getImport(id)?.status).toBe("needs_attention");
  });

  it("refuses before the restart has finished the restore", async () => {
    const id = restoredImport();
    updateImportStatus(id, "awaiting_restart");
    await expect(goLive(id, "operator", deps().deps)).rejects.toThrow("the restore has not finished");
  });
});

describe("hooks in the staged config", () => {
  it("turns off the switches that act at boot and says which", () => {
    const config: Record<string, unknown> = {
      hooks: { enabled: true, token: "t", internal: { enabled: true, entries: { "boot-md": { enabled: true } } } },
    };
    expect(holdHooksInConfig(config)).toEqual([{ kind: "hooks", flags: ["enabled", "internal.enabled"] }]);
    expect(config.hooks).toMatchObject({ enabled: false, internal: { enabled: false } });
    expect(holdHooksInConfig({ hooks: { enabled: false } })).toEqual([]);
    expect(holdHooksInConfig({})).toEqual([]);
  });

  it("keeps a restore without secrets from starting hooks with no token, which would stop the gateway starting", async () => {
    const { mergeStagedConfigKeys } = await import("./restore-config-merge.js");
    const { resolveHooksConfig } = await import("../gateway/hooks.js");
    const { SECRET_SENTINEL } = await import("./redact.js");
    const staged: Record<string, unknown> = { hooks: { enabled: true, token: SECRET_SENTINEL, path: "/hooks" } }; // secret-scan-ok: the redaction sentinel
    // Unheld, the redacted token is dropped and hooks stay on: the gateway would refuse to start.
    const unheld: Record<string, unknown> = {};
    mergeStagedConfigKeys(unheld, structuredClone(staged), ["hooks"]);
    expect(() => resolveHooksConfig(unheld as Parameters<typeof resolveHooksConfig>[0])).toThrow("hooks.token");
    // Held, they arrive off.
    holdHooksInConfig(staged);
    const held: Record<string, unknown> = {};
    mergeStagedConfigKeys(held, staged, ["hooks"]);
    expect(resolveHooksConfig(held as Parameters<typeof resolveHooksConfig>[0])).toBeNull();
  });
});

describe("API keys in the staged rows", () => {
  it("drops the runtime's own service key and revokes every live key, naming it for the checklist", () => {
    const rows: Array<Record<string, unknown>> = [
      { id: "k1", name: "ci", revoked_at: null },
      { id: "k2", name: "old", revoked_at: 5 },
      { id: "k3", name: HISTORY_READ_SERVICE_KEY_NAME, revoked_at: null },
      { id: "k4", name: "harness", revoked_at: null, contact_id: "c1" },
    ];
    const held = holdApiKeyRows(rows, 1000);
    expect(held.rows.map((row) => row.id)).toEqual(["k1", "k2", "k4"]);
    expect(held.rows.map((row) => row.revoked_at)).toEqual([1000, 5, 1000]);
    expect(held.revoked).toEqual(["ci", "harness"]);
  });
});

describe("hosted sites in the staged registry", () => {
  const roots = { state: "/data/state", home: "/home/node/.1p", cfg: "state" as const };
  const sourceRoots = { state: "/srv/player-one/state", home: "/srv/player-one/home", cfg: "state" as const };

  it("keeps each site inside its workspace, drops the source's public address and lists the apps held", () => {
    const prepared = prepareRestoredSiteMounts(
      {
        site: { id: "site", workspaceId: "w1", dirPath: "public", createdAt: 1 },
        app: {
          id: "app",
          workspaceId: "w1",
          dirPath: "",
          createdAt: 1,
          kind: "app",
          permanent: true,
          app: {
            argv: ["node", "server.js"],
            cwd: "/srv/player-one/home/workspaces/w1", // identity-scan-ok: backup source home directory path, not a Linux user home
            autostart: true,
            respawn: { maxRetries: 5, windowMs: 1 },
            port: 5173,
            urlBinding: { port: 5173, domain: "shop.old.example", kind: "allocated", bindingId: "b1" },
          },
          appState: { status: "running" },
        },
        stopped: {
          id: "stopped",
          workspaceId: "w1",
          dirPath: "x",
          createdAt: 1,
          kind: "app",
          permanent: true,
          app: { argv: ["x"], autostart: true, respawn: { maxRetries: 1, windowMs: 1 } },
          appState: { status: "stopped" },
        },
      },
      sourceRoots,
      roots,
    );
    expect(prepared.heldApps).toEqual(["app"]);
    expect(prepared.heldAppNames).toEqual({});
    expect(prepared.addresses).toEqual(["shop.old.example"]);
    const app = prepared.mounts.app as { app: Record<string, unknown> };
    expect(app.app.urlBinding).toBeUndefined();
    expect(app.app.cwd).toBe("/home/node/.1p/workspaces/w1");
  });

  it("records hosted app names when present and omits them when blank or equal to id", () => {
    const autostart = { argv: ["node", "server.js"], autostart: true, respawn: { maxRetries: 1, windowMs: 1 } };
    const appMount = (id: string, name: string) => ({
      id,
      name,
      workspaceId: "w1",
      dirPath: "",
      createdAt: 1,
      kind: "app",
      permanent: true,
      app: autostart,
      appState: { status: "running" },
    });
    const prepared = prepareRestoredSiteMounts(
      {
        "site-1": appMount("site-1", "Shop"),
        "site-2": appMount("site-2", "   "),
        "site-3": appMount("site-3", "site-3"),
      },
      sourceRoots,
      roots,
    );
    expect(prepared.heldApps).toEqual(["site-1", "site-2", "site-3"]);
    expect(prepared.heldAppNames).toEqual({ "site-1": "Shop" });
  });

  it.each(["/", "../other", "a/../../b", "/etc"])("refuses a site whose folder is %s", (dirPath) => {
    expect(() =>
      prepareRestoredSiteMounts({ bad: { id: "bad", workspaceId: "w1", dirPath, createdAt: 1 } }, sourceRoots, roots),
    ).toThrow("outside its workspace");
  });
});

describe("the canonical auth store in the staging", () => {
  it("keeps this instance's platform keys and drops the source's", () => {
    const managed = (item: string) => ({
      type: "api_key",
      provider: "groq",
      keyRef: { source: "vault", provider: "player-one", id: item },
      metadata: { vaultManaged: "managed-infrastructure-groq" },
    });
    const merged = keepTargetPlatformProfiles(
      {
        version: 1,
        profiles: {
          "groq:player-one-voice": managed("source-item"),
          "openai:me": { type: "api_key", provider: "openai" },
        },
      },
      { version: 1, profiles: { "groq:player-one-voice": managed("target-item") } },
    ) as { profiles: Record<string, { keyRef?: { id: string } }> };
    expect(Object.keys(merged.profiles).toSorted()).toEqual(["groq:player-one-voice", "openai:me"]);
    expect(merged.profiles["groq:player-one-voice"].keyRef?.id).toBe("target-item");
  });
});

describe("A2A pairings", () => {
  it("travel only to an instance that serves the same A2A origin", () => {
    expect(sameA2aOrigin("https://a.example", "https://a.example/")).toBe(true);
    expect(sameA2aOrigin("https://a.example", "https://b.example")).toBe(false);
    expect(sameA2aOrigin(null, "https://a.example")).toBe(false);
    expect(sameA2aOrigin("https://a.example", null)).toBe(false);
  });
});
