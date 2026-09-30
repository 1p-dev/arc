import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  holdChannelAccountsInConfig,
  holdWebhookRows,
  listConfiguredChannelAccounts,
  setChannelAccountsEnabled,
} = await import("./restore-hold.js");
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
        ...overrides,
      },
    };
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
    expect(await goLive(id, "operator", goLiveDeps)).toEqual({ enabled: [] });
    expect(calls.webhooks).toEqual(["w1"]);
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
