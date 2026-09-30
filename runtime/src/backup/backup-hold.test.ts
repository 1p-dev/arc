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

const { closeOrchestrationDb, setOrchestrationDbPathForTests } = await import("../easy-db/orchestration-store.js");
const { restoreFlowTriggerStates } = await import("./apply-flows.js");
const { scheduledTaskApplier } = await import("./apply-knowledge.js");
const { flowArchiveSegment } = await import("./pack.js");
const { createImport, getImport, updateImportStatus } = await import("./registry.js");
const { goLive } = await import("./restore-golive.js");
const {
  RestoreHoldCollector,
  heldCodeStagingDir,
  holdApiKeyRows,
  holdChannelAccountsInConfig,
  holdHooksInConfig,
  holdWebhookRows,
  listConfiguredChannelAccounts,
  sameA2aOrigin,
  setChannelAccountsEnabled,
} = await import("./restore-hold.js");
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
  it("disables enabled, unrevoked endpoints and nothing else", () => {
    const rows: Array<Record<string, unknown>> = [
      { id: "w1", enabled: 1, revokedAt: null },
      { id: "w2", enabled: 0, revokedAt: null },
      { id: "w3", enabled: 1, revokedAt: 5 },
    ];
    expect(holdWebhookRows(rows)).toEqual([{ kind: "webhook", id: "w1" }]);
    expect(rows.map((row) => row.enabled)).toEqual([0, 0, 1]);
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
});

describe("the scheduled-task applier under a full restore", () => {
  function stageTask(stagingDir: string, id: string, enabled: boolean): void {
    const dir = join(stagingDir, "scheduledTasks", flowArchiveSegment(id));
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "task.json"),
      JSON.stringify({ job: { id, name: id, enabled, agentId: "main" }, requiresDeliveryReconnect: false }),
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

  it("leaves a merge (Import chosen items) as it is today: no hold, the task keeps its state", async () => {
    const written = adapter();
    stageTask(tmp, "t-on", true);
    await scheduledTaskApplier.apply(entity("t-on"), {
      stagingDir: tmp,
      resolution: "overwrite",
      includeSecrets: false,
    });
    expect(written[0].enabled).toBe(true);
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
    expect(state.checklist[0].done).toBe(true);

    // A second press changes nothing.
    expect(await goLive(id, "operator", goLiveDeps)).toEqual({ enabled: [], failed: [], restarting: false });
    expect(calls.webhooks).toEqual(["w1"]);
  });

  it("removes the marker and starts every channel only once everything is released", async () => {
    const id = restoredImport();
    writeMarker();
    let failWebhook = true;
    const { deps: goLiveDeps, calls } = deps({
      enableWebhook: async () => {
        if (failWebhook) {
          throw new Error("store busy");
        }
        return true;
      },
    });
    await goLive(id, "operator", goLiveDeps);
    // Something is still held, so nothing the marker keeps down starts yet.
    expect(isRestoreHoldActive({ state: tmp })).toBe(true);
    expect(calls.started).toEqual([]);

    failWebhook = false;
    const second = await goLive(id, "operator", goLiveDeps);
    expect(second.restarting).toBe(false);
    expect(isRestoreHoldActive({ state: tmp })).toBe(false);
    expect(calls.started).toEqual(["channels"]);
  });

  it("releases a restore that finished with steps to look at, keeping its status", async () => {
    const id = restoredImport();
    updateImportStatus(id, "needs_attention", { error: "a step failed" });
    const answer = await goLive(id, "operator", deps().deps);
    expect(answer.enabled).toHaveLength(5);
    expect(getImport(id)?.status).toBe("needs_attention");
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

  it("never overwrites a plugin already installed here, and keeps the hold", async () => {
    const id = "golive3";
    createImport(id, "operator");
    updateImportStatus(id, "applied");
    patchRestoreState(id, {
      hold: {
        importId: id,
        createdAt: "2026-09-30T10:00:00.000Z",
        releasedAt: null,
        items: [{ kind: "installedCode", store: "plugins", name: "acme" }],
      },
      checklist: [],
    });
    writeMarker();
    mkdirSync(join(tmp, heldCodeStagingDir(id), "extensions/acme"), { recursive: true });
    mkdirSync(join(tmp, "extensions/acme"), { recursive: true });
    writeFileSync(join(tmp, "extensions/acme/index.js"), "mine\n");
    const answer = await goLive(id, "operator", deps().deps);
    expect(answer).toEqual({
      enabled: [],
      failed: [expect.stringContaining("already exists here")],
      restarting: false,
    });
    expect(readFileSync(join(tmp, "extensions/acme/index.js"), "utf-8")).toBe("mine\n");
    expect(getImport(id)?.error).toContain("already exists here");
    expect(isRestoreHoldActive({ state: tmp })).toBe(true);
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

  it("keeps the hold open when something could not be enabled, and a retry finishes it", async () => {
    const id = restoredImport();
    let failWebhook = true;
    const { deps: goLiveDeps } = deps({
      enableWebhook: async () => {
        if (failWebhook) {
          throw new Error("store busy");
        }
        return true;
      },
    });
    const first = await goLive(id, "operator", goLiveDeps);
    expect(first.enabled.map((item) => item.kind)).not.toContain("webhook");
    expect(readRestoreState(getImport(id)!).hold?.releasedAt).toBeNull();
    expect(getImport(id)?.error).toContain("store busy");

    failWebhook = false;
    const second = await goLive(id, "operator", goLiveDeps);
    expect(second.enabled.map((item) => item.kind)).toContain("webhook");
    expect(readRestoreState(getImport(id)!).hold?.releasedAt).not.toBeNull();
    expect(getImport(id)?.error).toBeNull();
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
  const roots = { state: "/data/state", home: "/home/node/.openclaw", cfg: "state" as const };
  const sourceRoots = { state: "/srv/easy/state", home: "/srv/easy/home", cfg: "state" as const };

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
            cwd: "/srv/easy/home/workspaces/w1",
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
    expect(prepared.addresses).toEqual(["shop.old.example"]);
    const app = prepared.mounts.app as { app: Record<string, unknown> };
    expect(app.app.urlBinding).toBeUndefined();
    expect(app.app.cwd).toBe("/home/node/.openclaw/workspaces/w1");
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
      keyRef: { source: "vault", provider: "easy", id: item },
      metadata: { vaultManaged: "managed-infrastructure-groq" },
    });
    const merged = keepTargetPlatformProfiles(
      {
        version: 1,
        profiles: { "groq:easy-voice": managed("source-item"), "openai:me": { type: "api_key", provider: "openai" } },
      },
      { version: 1, profiles: { "groq:easy-voice": managed("target-item") } },
    ) as { profiles: Record<string, { keyRef?: { id: string } }> };
    expect(Object.keys(merged.profiles).toSorted()).toEqual(["groq:easy-voice", "openai:me"]);
    expect(merged.profiles["groq:easy-voice"].keyRef?.id).toBe("target-item");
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
