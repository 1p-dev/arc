/**
 * Characterisation pins for what `setupOperatorChannel` WIRES -- the last
 * chunk-16 file, and the half its two hook suites do not cover.
 *
 * Five wirings, and every one of them fails silently if it stops happening:
 * the config reader (without it `readConfig` falls back to an empty document,
 * so every routing tier resolves to in-app only and every reply matcher decides
 * the operator's own chat is not a configured target); the outbound sender
 * (without it `askOperator` reports `sender_not_wired` per external channel
 * while the in-app mirror keeps succeeding); the in-app and Telegram return
 * adapters, which must be registered BEFORE the hooks so the inbound router can
 * find them; and the 60-second timeout sweep, one job on the gateway's
 * maintenance scheduler (#13) however many times `register()` runs in the
 * process.
 *
 * Written against the plugin implementation immediately before the move, on
 * the base where lane 17 repointed the flow bridge onto
 * `player-one/plugin-sdk/player-one-flowdown` and dropped the `api` argument from
 * `emitProviderEvent`. The doubles name the RUNTIME modules the registrar
 * reaches through the seam, so they hold after the move too.
 */

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  emitProviderEvent: vi.fn(),
  readOperatorChannelConfig: vi.fn(),
  sendRuntimeChannelMessage: vi.fn(),
}));

vi.mock("../../runtime/src/flowdown/runtime/provider-events.js", () => ({
  emitProviderEvent: mocks.emitProviderEvent,
}));

vi.mock("../../runtime/src/channels/operator/store.js", () => ({
  readOperatorChannelConfig: mocks.readOperatorChannelConfig,
  writeOperatorChannelConfig: vi.fn(),
  resolveOperatorChannelConfigPaths: () => ({ canonical: "", legacy: "" }),
}));

vi.mock("../../runtime/src/channels/runtime-channel-send.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendRuntimeChannelMessage: mocks.sendRuntimeChannelMessage,
}));

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  getOperatorChannelAdapter,
  listOperatorChannelAdapters,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "../../runtime/src/channels/operator/registry.js";
import {
  OPERATOR_TIMEOUT_SWEEP_JOB,
  setupOperatorChannel,
  stopOperatorTimeoutSweep,
} from "../../runtime/src/channels/operator/setup.js";
import {
  __resetMaintenanceRegistrationsForTest,
  type MaintenanceScheduler,
  startMaintenanceScheduler,
} from "../../runtime/src/gateway/maintenance-scheduler.js";
import { __resetPeriodicTasksForTest } from "../../runtime/src/infra/periodic-tasks.js";

type Api = Parameters<typeof setupOperatorChannel>[0];

let tmpDb: string;
let logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
let hooks: string[];
let registeredMethods: string[];

function fakeApi(overrides: Record<string, unknown> = {}): Api {
  return {
    id: "team-orchestration",
    name: "Job Orchestration",
    source: "/plugins/team-orchestration",
    rootDir: "/plugins/team-orchestration",
    registerGatewayMethod: (method: string) => registeredMethods.push(method),
    on: (name: string) => hooks.push(name),
    logger,
    ...overrides,
  } as unknown as Api;
}

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "operator-setup-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.readOperatorChannelConfig.mockReturnValue({});
  mocks.emitProviderEvent.mockResolvedValue({ matchedFlowNames: [] });
  mocks.sendRuntimeChannelMessage.mockResolvedValue({
    ok: true,
    channel: "telegram",
    to: "1",
    accountId: null,
    conversationId: "1",
    messageId: "m-1",
  });
  logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  hooks = [];
  registeredMethods = [];
  clearOperatorChannelAdapters();
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  // The sweep is registered once per process and outlives a test: take it off
  // and forget every registration, so each test sets the channel up afresh.
  stopOperatorTimeoutSweep();
  __resetMaintenanceRegistrationsForTest();
});

afterEach(() => {
  vi.useRealTimers();
  closeDb();
  setDbPathForTests(null);
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  clearOperatorChannelAdapters();
  stopOperatorTimeoutSweep();
  __resetMaintenanceRegistrationsForTest();
  __resetPeriodicTasksForTest();
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe("setupOperatorChannel: the config reader (wiring 1)", () => {
  it("installs a reader that normalises the stored channels and defaults routing", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({
      channels: { telegram: { chat_id: 12345 } },
    });
    setupOperatorChannel(fakeApi());

    // Read through the registry rather than the returned closure: what matters
    // is that askOperator resolves a target from it.
    const { notifiedChannels } = await askOperator({
      question: "q",
      source: { kind: "agent", agentId: "a" },
      channels: ["telegram"],
    });

    expect(notifiedChannels).toEqual(["telegram", "in-app"]);
    const [, sent] = mocks.sendRuntimeChannelMessage.mock.calls[0] as [unknown, Record<string, unknown>];
    // The legacy single-object shape was normalised and the number coerced.
    expect(sent.to).toBe("12345");
  });

  it("answers an empty routing table rather than undefined", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({ channels: {} });
    setupOperatorChannel(fakeApi());

    // No routing at all: every ask still mirrors to in-app and nothing throws.
    await expect(
      askOperator({ question: "q", source: { kind: "agent", agentId: "a" } }),
    ).resolves.toMatchObject({ notifiedChannels: ["in-app"], failedChannels: [] });
  });
});

describe("setupOperatorChannel: the outbound sender (wiring 2)", () => {
  it("routes through the session-aware runtime with an operator idempotency key", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({
      channels: { telegram: [{ chat_id: "4321", account: "acct-1" }] },
    });
    setupOperatorChannel(fakeApi());

    const { requestId } = await askOperator({
      question: "ship it?",
      source: { kind: "agent", agentId: "a" },
      channels: ["telegram"],
    });

    expect(mocks.sendRuntimeChannelMessage).toHaveBeenCalledTimes(1);
    const [api, params] = mocks.sendRuntimeChannelMessage.mock.calls[0] as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(api.id).toBe("team-orchestration");
    expect(params).toMatchObject({
      channel: "telegram",
      to: "4321",
      accountId: "acct-1",
      idempotencyKey: `op_${requestId}_telegram`,
      sessionKeyPrefix: "operator",
    });
  });

  it("picks the address field in order, falling back to the first string that is not a label", async () => {
    for (const [target, expected] of [
      [{ user_id: "u1" }, "u1"],
      [{ address: "a@b.c" }, "a@b.c"],
      [{ jid: "441@c.us" }, "441@c.us"],
      [{ phone: "+441" }, "+441"],
      [{ to: "t1" }, "t1"],
      [{ label: "work", account: "acct", handle: "h1" }, "h1"],
      [{ chat_id: "c1", user_id: "u1" }, "c1"],
    ] as Array<[Record<string, string>, string]>) {
      mocks.sendRuntimeChannelMessage.mockClear();
      mocks.readOperatorChannelConfig.mockReturnValue({ channels: { telegram: [target] } });
      setupOperatorChannel(fakeApi());
      await askOperator({
        question: "q",
        source: { kind: "agent", agentId: "a" },
        channels: ["telegram"],
      });
      const [, params] = mocks.sendRuntimeChannelMessage.mock.calls[0] as [unknown, Record<string, unknown>];
      expect(params.to, JSON.stringify(target)).toBe(expected);
    }
  });

  it("refuses a target with no address field at all, without calling the runtime", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({
      channels: { telegram: [{ label: "work", account: "acct-1" }] },
    });
    setupOperatorChannel(fakeApi());

    const result = await askOperator({
      question: "q",
      source: { kind: "agent", agentId: "a" },
      channels: ["telegram"],
    });

    // Tagged `telegram[work]`, not `telegram`: the target carries a label, and
    // the per-target tagging is what lets the UI name the one that broke.
    expect(result.failedChannels).toEqual([
      { channel: "telegram[work]", error: "no_target_field" },
    ]);
    expect(mocks.sendRuntimeChannelMessage).not.toHaveBeenCalled();
  });

  it("passes a runtime failure straight back, and reshapes a success", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({ channels: { telegram: [{ chat_id: "1" }] } });
    setupOperatorChannel(fakeApi());

    mocks.sendRuntimeChannelMessage.mockResolvedValue({ ok: false, error: "chat not found" });
    await expect(
      askOperator({ question: "q", source: { kind: "agent", agentId: "a" }, channels: ["telegram"] }),
    ).resolves.toMatchObject({
      failedChannels: [{ channel: "telegram", error: "chat not found" }],
    });

    // Success: the delivery row is written from the reshaped result, so a
    // messageId that failed to survive the reshape would silently end exact
    // Reply correlation.
    mocks.sendRuntimeChannelMessage.mockResolvedValue({
      ok: true,
      channel: "telegram",
      to: "1",
      accountId: "acct-live",
      conversationId: "conv-9",
      messageId: "m-42",
    });
    const { requestId } = await askOperator({
      question: "q2",
      source: { kind: "agent", agentId: "a" },
      channels: ["telegram"],
    });
    const { getOrchestrationDb: getDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
    const row = getDb()
      .prepare("SELECT * FROM operator_request_deliveries WHERE requestId = ?")
      .get(requestId) as Record<string, string>;
    expect(row).toMatchObject({
      channel: "telegram",
      accountId: "acct-live",
      conversationId: "conv-9",
      messageId: "m-42",
    });
  });
});

describe("setupOperatorChannel: the return adapters (wiring 3)", () => {
  it("registers in-app and telegram, and logs the plugin identity it binds them with", () => {
    setupOperatorChannel(fakeApi());

    expect(listOperatorChannelAdapters().map((a) => a.id).toSorted()).toEqual([
      "in-app",
      "telegram",
    ]);
    expect(getOperatorChannelAdapter("in-app")?.enabled()).toBe(true);
    expect(getOperatorChannelAdapter("telegram")?.enabled()).toBe(true);
    expect(logger.info).toHaveBeenCalledWith(
      "[operator-channel] registering telegram adapter with pluginId='team-orchestration' pluginName='Job Orchestration' pluginRoot='/plugins/team-orchestration'",
    );
  });

  it("falls back to `source` when the api reports no rootDir", () => {
    setupOperatorChannel(fakeApi({ rootDir: undefined }));
    expect(logger.info).toHaveBeenCalledWith(
      "[operator-channel] registering telegram adapter with pluginId='team-orchestration' pluginName='Job Orchestration' pluginRoot='/plugins/team-orchestration'",
    );
  });

  it("registers the adapters BEFORE the hooks that look them up", () => {
    const order: string[] = [];
    setupOperatorChannel(
      fakeApi({
        on: (name: string) => {
          // Both adapters must already be findable when a hook is installed,
          // or the first inbound of the boot races the registration.
          order.push(`hook:${name}:adapters=${listOperatorChannelAdapters().length}`);
        },
      }),
    );
    expect(order).toEqual([
      "hook:inbound_claim:adapters=2",
      "hook:message_received:adapters=2",
    ]);
  });

  it("re-registering replaces rather than accumulates", () => {
    setupOperatorChannel(fakeApi());
    setupOperatorChannel(fakeApi());
    expect(listOperatorChannelAdapters()).toHaveLength(2);
  });
});

describe("setupOperatorChannel: the hooks and the methods it no longer registers (wiring 4)", () => {
  it("installs exactly the two hooks and registers NO gateway method", () => {
    setupOperatorChannel(fakeApi());
    expect(hooks).toEqual(["inbound_claim", "message_received"]);
    // The eleven operator.* names are core handlers; registering one here
    // would be a duplicate-registration diagnostic at boot.
    expect(registeredMethods).toEqual([]);
  });

  it("announces that it is wired", () => {
    setupOperatorChannel(fakeApi());
    expect(logger.info).toHaveBeenCalledWith(
      "[operator-channel] wired (gateway methods + inbound_claim + outbound + flow callback)",
    );
  });
});

describe("setupOperatorChannel: the timeout sweep (wiring 5)", () => {
  // The sweep is a job on the gateway's maintenance scheduler (#13), so these
  // start one, as the gateway does, and read what it holds.
  let gateway: MaintenanceScheduler | null = null;
  const schedulerErrors: string[] = [];

  const startGatewayScheduler = (): MaintenanceScheduler => {
    gateway = startMaintenanceScheduler({
      jobs: [],
      acceptRegistrations: true,
      log: { info: () => {}, warn: () => {}, error: (line) => schedulerErrors.push(line) },
    });
    return gateway;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    schedulerErrors.length = 0;
  });

  afterEach(async () => {
    await gateway?.stop({ timeoutMs: 0 });
    gateway = null;
  });

  it("registers one 60s job and never a second in the same process", () => {
    const scheduler = startGatewayScheduler();

    setupOperatorChannel(fakeApi());
    expect(scheduler.snapshot().jobs.map((job) => [job.name, job.intervalMs])).toEqual([
      [OPERATOR_TIMEOUT_SWEEP_JOB, 60_000],
    ]);

    setupOperatorChannel(fakeApi());
    expect(scheduler.snapshot().jobs).toHaveLength(1);
    // A second registration of the name would have been refused, and said so.
    expect(logger.warn).not.toHaveBeenCalled();

    // Control: with the sweep stopped the same call DOES register it again, so
    // the single job above is the once-per-process slot and not a setup that
    // stopped registering.
    stopOperatorTimeoutSweep();
    expect(scheduler.snapshot().jobs).toEqual([]);
    setupOperatorChannel(fakeApi());
    expect(scheduler.snapshot().jobs.map((job) => job.name)).toEqual([OPERATOR_TIMEOUT_SWEEP_JOB]);
  });

  it("sweeps timed-out requests a minute after setup, on the scheduler", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({ channels: {} });
    const scheduler = startGatewayScheduler();
    setupOperatorChannel(fakeApi());
    // The sweep is the backstop: setup also starts the deadline timer, which
    // times a request out at its own deadline (channels/operator/deadline.test.ts).
    // Stopped here, so this pins the minute's sweep on its own.
    stopOperatorDeadlineTimer();

    const { requestId } = await askOperator({
      question: "q",
      source: { kind: "agent", agentId: "a" },
      timeoutMs: 1,
    });
    const { getOrchestrationDb: getDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
    const status = () =>
      (getDb().prepare("SELECT status FROM operator_requests WHERE id = ?").get(requestId) as { status: string })
        .status;
    getDb()
      .prepare("UPDATE operator_requests SET deadline = ? WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), requestId);

    await vi.advanceTimersByTimeAsync(59_000);
    expect(status()).toBe("pending");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(status()).toBe("timed_out");
    expect(scheduler.snapshot().jobs[0]).toMatchObject({ name: OPERATOR_TIMEOUT_SWEEP_JOB, runs: 1, failures: 0 });
    expect(schedulerErrors).toEqual([]);
  });
  it("times a request out at its own deadline, before the sweep's minute (25 Nov 2026)", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({ channels: {} });
    const scheduler = startGatewayScheduler();
    setupOperatorChannel(fakeApi());

    const { requestId } = await askOperator({
      question: "q",
      source: { kind: "agent", agentId: "a" },
      timeoutMs: 5_000,
    });
    const { getOrchestrationDb: getDb } = await import("../../runtime/src/player-one-db/orchestration-store.js");
    const status = () =>
      (getDb().prepare("SELECT status FROM operator_requests WHERE id = ?").get(requestId) as { status: string })
        .status;

    await vi.advanceTimersByTimeAsync(4_900);
    expect(status()).toBe("pending");
    await vi.advanceTimersByTimeAsync(200);
    expect(status()).toBe("timed_out");
    // The minute's sweep has not run yet: the deadline timer did it.
    expect(scheduler.snapshot().jobs[0]).toMatchObject({ name: OPERATOR_TIMEOUT_SWEEP_JOB, runs: 0 });
    expect(schedulerErrors).toEqual([]);
  });
});
