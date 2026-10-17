/**
 * Characterisation pins for the channel-provider reconciler -- 345 lines with
 * NO test naming any of its five exports.
 *
 * Chunk 17, lane 17B, series 17B-g. Written green against
 * `plugin/src/channelProviderReconciler.ts`, then repointed with it at
 * `runtime/src/flowdown/ingress/channel-provider-reconciler.ts`.
 *
 * It is the bridge between 1p.json's channel adapters and the
 * flow_providers rows a flow's `channel:` capability is substantiated from
 * (17B-f pinned the other end: a channel capability needs a live
 * adapter-managed provider row). It also owns a 60-second cadence, which is why
 * its module state moves onto a global symbol in the same commit; the cadence
 * is a job on the gateway's maintenance scheduler now (#13).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { closeOrchestrationDb as closeDb, getOrchestrationDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  CHANNEL_PROVIDER_RECONCILE_JOB,
  parseChannelAdapterProviderId,
  reconcileChannelProvidersOnce,
  startChannelProviderReconciler,
  stopChannelProviderReconciler,
} from "../../runtime/src/flowdown/ingress/channel-provider-reconciler.js";
import {
  __resetMaintenanceRegistrationsForTest,
  type MaintenanceScheduler,
  startMaintenanceScheduler,
} from "../../runtime/src/gateway/maintenance-scheduler.js";
import { __resetPeriodicTasksForTest } from "../../runtime/src/infra/periodic-tasks.js";
import {
  getFlowProvider,
  listFlowProvidersByManagedBy,
  upsertChannelAdapterProvider,
  type FlowProvider,
} from "../../runtime/src/flowdown/store/provider-registry.js";
import { addChannel, createContact } from "../../runtime/src/flowdown/runtime/contacts.js";

let directory: string;
let configPath: string;
const savedEnv = new Map<string, string | undefined>();

/**
 * The sweep reads the live config through `resolvePlayerOneConfigPath()`, never a
 * literal. Point the canon resolver at a temp file rather than reaching for a
 * path: on k8s the live config is `/data/state/1p.json` and on bare metal
 * it is somewhere else entirely, and a test that hardcodes either is a test
 * that only runs on one of them.
 */
function writeConfig(config: unknown): void {
  writeFileSync(configPath, JSON.stringify(config, null, 2), "utf-8");
}

/** Every channel-adapter row after a sweep, keyed by id. */
function sweep(): Map<string, FlowProvider> {
  reconcileChannelProvidersOnce();
  return new Map(listFlowProvidersByManagedBy("channel-adapter").map((row) => [row.id, row]));
}

/**
 * A provider from the OTHER family. There is no public writer for one that does
 * not read a compiled artifact off disk, and this is a fixture rather than the
 * behaviour under test, so the row goes in directly.
 */
function seedCompiledArtifactProvider(id: string): void {
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      `INSERT INTO flow_providers (
         id, workspaceId, name, description, path, kind, state, manifestHash,
         manifestJson, artifactJson, createdAt, updatedAt, approvedAt, approvedBy,
         lastError, managedBy
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      "ws-1",
      "daily",
      null,
      "flows/daily/FLOW.md",
      "cron",
      "active",
      "hash",
      "{}",
      null,
      now,
      now,
      now,
      "operator",
      null,
      "compiled-artifact",
    );
}

function metadataOf(row: FlowProvider | undefined): Record<string, unknown> {
  return (row?.manifest as { metadata?: Record<string, unknown> } | undefined)?.metadata ?? {};
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "channel-reconciler-"));
  configPath = join(directory, "1p.json");
  for (const key of ["PLAYER_ONE_CONFIG_PATH"]) {
    savedEnv.set(key, process.env[key]);
  }
  delete process.env.PLAYER_ONE_CONFIG_PATH;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  stopChannelProviderReconciler();
  closeDb();
  setDbPathForTests(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  rmSync(directory, { recursive: true, force: true });
  vi.useRealTimers();
});

describe("parseChannelAdapterProviderId", () => {
  it("splits at the FIRST dash, because account ids may contain dashes", () => {
    expect(parseChannelAdapterProviderId("channel-message-telegram-main")).toEqual({
      channelId: "telegram",
      accountId: "main",
    });
    expect(parseChannelAdapterProviderId("channel-message-slack-acme-support-eu")).toEqual({
      channelId: "slack",
      accountId: "acme-support-eu",
    });
  });

  it("round-trips the synthesised default account", () => {
    expect(parseChannelAdapterProviderId("channel-message-email-default")).toEqual({
      channelId: "email",
      accountId: "default",
    });
  });

  it.each([
    ["a provider id from another family", "flow_provider_abc123"],
    ["the bare prefix", "channel-message-"],
    ["a channel with no account", "channel-message-telegram"],
    ["an empty channel id", "channel-message--main"],
    ["an empty account id", "channel-message-telegram-"],
  ])("answers null for %s", (_label, id) => {
    expect(parseChannelAdapterProviderId(id)).toBeNull();
  });
});

// Its cadence is the gateway's maintenance scheduler's (#13): one job, a
// minute after the first start and every minute after, never in the same tick
// as another maintenance job. The cases start a scheduler as the gateway does.
describe("the reconcile job", () => {
  let gateway: MaintenanceScheduler | null = null;

  function startGatewayScheduler(): MaintenanceScheduler {
    gateway = startMaintenanceScheduler({
      jobs: [],
      acceptRegistrations: true,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    return gateway;
  }

  const rowIds = (): string[] => listFlowProvidersByManagedBy("channel-adapter").map((row) => row.id).sort();

  afterEach(() => {
    stopChannelProviderReconciler();
    void gateway?.stop({ timeoutMs: 0 });
    gateway = null;
    __resetMaintenanceRegistrationsForTest();
    __resetPeriodicTasksForTest();
  });

  /**
   * `startChannelProviderReconciler` documents itself as idempotent, and the
   * guard is what makes that true: a second call must not add a second job
   * over the same config file and the same rows.
   */
  it("puts one job on the scheduler however many times it is started", () => {
    vi.useFakeTimers();
    const scheduler = startGatewayScheduler();
    startChannelProviderReconciler();
    startChannelProviderReconciler();
    startChannelProviderReconciler();
    expect(scheduler.snapshot().jobs.map((job) => [job.name, job.intervalMs])).toEqual([
      [CHANNEL_PROVIDER_RECONCILE_JOB, 60_000],
    ]);
  });

  it("reconciles once on start, then a minute later and every minute after", async () => {
    vi.useFakeTimers();
    startGatewayScheduler();
    writeConfig({ channels: { telegram: { accounts: { main: {} } } } });
    startChannelProviderReconciler();
    // The pass at start is the caller's, before any job runs.
    expect(rowIds()).toEqual(["channel-message-telegram-main"]);

    writeConfig({ channels: { telegram: { accounts: { main: {}, ops: {} } } } });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(rowIds()).toEqual(["channel-message-telegram-main"]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rowIds()).toEqual(["channel-message-telegram-main", "channel-message-telegram-ops"]);

    writeConfig({ channels: { telegram: { accounts: { main: {}, ops: {} } }, slack: { accounts: { eu: {} } } } });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(rowIds()).not.toContain("channel-message-slack-eu");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rowIds()).toContain("channel-message-slack-eu");
  });

  it("stops: the job leaves the scheduler, nothing reconciles after, and stopping twice is safe", async () => {
    vi.useFakeTimers();
    const scheduler = startGatewayScheduler();
    writeConfig({ channels: { telegram: { accounts: { main: {} } } } });
    startChannelProviderReconciler();
    stopChannelProviderReconciler();
    expect(scheduler.snapshot().jobs).toEqual([]);
    expect(() => stopChannelProviderReconciler()).not.toThrow();

    writeConfig({ channels: { telegram: { accounts: { main: {}, ops: {} } } } });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(rowIds()).toEqual(["channel-message-telegram-main"]);
  });

  it("starts again after a stop", () => {
    vi.useFakeTimers();
    const scheduler = startGatewayScheduler();
    startChannelProviderReconciler();
    stopChannelProviderReconciler();
    startChannelProviderReconciler();
    expect(scheduler.snapshot().jobs.map((job) => job.name)).toEqual([CHANNEL_PROVIDER_RECONCILE_JOB]);
  });

  it("stopping without ever starting is safe", () => {
    expect(() => stopChannelProviderReconciler()).not.toThrow();
  });
});

/**
 * The sweep body. Verified live on deploy 54 only as "one sweep per minute";
 * what a minute of inotify cannot show is which rows the sweep decides to
 * write, and that decision is the whole module. Everything below drives
 * `reconcileChannelProvidersOnce` against a fixture config and a temp store,
 * because `enumerateChannelAccounts`, `buildProviderRow`, `stripSensitive` and
 * the contact hint are module-private and observable only through the rows.
 */
describe("reconcileChannelProvidersOnce -- enumerating accounts", () => {
  it("writes one row per (channel, account) pair", () => {
    writeConfig({
      channels: {
        telegram: { accounts: { main: {}, ops: {} } },
      },
    });
    const rows = sweep();
    expect([...rows.keys()].sort()).toEqual([
      "channel-message-telegram-main",
      "channel-message-telegram-ops",
    ]);
    expect(rows.get("channel-message-telegram-main")?.name).toBe("telegram-main-channel");
    expect(rows.get("channel-message-telegram-ops")?.name).toBe("telegram-ops-channel");
  });

  /**
   * Some adapters are single-instance and carry no `accounts` map at all. They
   * get the synthesised "default" account, and the NAME drops the account
   * segment -- "email-channel", not "email-default-channel". `17B-g` pinned the
   * other half of this round trip: `parseChannelAdapterProviderId` splits the
   * id back into email/default.
   */
  it("synthesises a 'default' account for a channel with no accounts map", () => {
    writeConfig({ channels: { email: { address: "ops@example.com" } } });
    const row = sweep().get("channel-message-email-default");
    expect(row?.name).toBe("email-channel");
    expect(row?.path).toBe("(channel-adapter: email/default)");
    expect(row?.manifest).toMatchObject({
      managedBy: "channel-adapter",
      channel: "email",
      accountId: "default",
      eventTypes: ["channel.message"],
      synthetic: false,
    });
  });

  it("skips in-app, which is not a flow-trigger source", () => {
    writeConfig({ channels: { "in-app": { accounts: { web: {} } }, telegram: {} } });
    expect([...sweep().keys()]).toEqual(["channel-message-telegram-default"]);
  });

  it.each([
    ["a non-object channel value", { channels: { telegram: 7 } }],
    ["a non-object channels map", { channels: "telegram" }],
    ["no channels key at all", { models: {} }],
    ["an empty config object", {}],
  ])("writes nothing for %s", (_label, config) => {
    writeConfig(config);
    expect([...sweep().keys()]).toEqual([]);
  });

  it("skips a non-object account value but keeps its siblings", () => {
    writeConfig({ channels: { slack: { accounts: { good: {}, bad: null, worse: 3 } } } });
    expect([...sweep().keys()]).toEqual(["channel-message-slack-good"]);
  });

  /**
   * Control for the four "writes nothing" cases above: the same fixture and the
   * same store DO produce a row when the config has one, so an empty result is
   * a decision and not a broken harness.
   */
  it("control: the same fixture and store write a row when the config has one", () => {
    writeConfig({ channels: { telegram: { accounts: { main: {} } } } });
    expect([...sweep().keys()]).toEqual(["channel-message-telegram-main"]);
  });

  it.each([
    ["the config file is absent", null],
    ["the config file is empty", ""],
    ["the config file is not JSON", "{ not json"],
  ])("writes nothing when %s", (_label, contents) => {
    if (contents !== null) writeFileSync(configPath, contents, "utf-8");
    expect([...sweep().keys()]).toEqual([]);
  });
});

describe("reconcileChannelProvidersOnce -- the enabled mapping", () => {
  it("defaults an unflagged channel to active and stamps the approval", () => {
    writeConfig({ channels: { telegram: { accounts: { main: {} } } } });
    const row = sweep().get("channel-message-telegram-main");
    expect(row?.state).toBe("active");
    expect(row?.approvedBy).toBe("channel-adapter");
    expect(row?.approvedAt).toEqual(expect.any(String));
  });

  it("maps enabled:false on the channel to state 'disabled' with no approval", () => {
    writeConfig({ channels: { telegram: { enabled: false, accounts: { main: {} } } } });
    const row = sweep().get("channel-message-telegram-main");
    expect(row?.state).toBe("disabled");
    expect(row?.approvedBy).toBeNull();
    expect(row?.approvedAt).toBeNull();
  });

  it("maps enabled:false on ONE account without touching its sibling", () => {
    writeConfig({
      channels: { telegram: { accounts: { main: {}, retired: { enabled: false } } } },
    });
    const rows = sweep();
    expect(rows.get("channel-message-telegram-main")?.state).toBe("active");
    expect(rows.get("channel-message-telegram-retired")?.state).toBe("disabled");
  });

  /** The two flags are ANDed: a disabled channel disables every account under it. */
  it("lets the channel flag override an account that says enabled:true", () => {
    writeConfig({
      channels: { telegram: { enabled: false, accounts: { main: { enabled: true } } } },
    });
    expect(sweep().get("channel-message-telegram-main")?.state).toBe("disabled");
  });

  /**
   * The bug that made the UI toggle revert. `enabled()` on the operator-channel
   * adapter is about OUTBOUND notification; email has no such adapter and is
   * still a valid inbound source. With the adapter registry empty -- as it is
   * here -- an enabled channel must still come out active.
   */
  it("does not gate inbound on an operator-channel adapter being registered", () => {
    writeConfig({ channels: { email: { address: "ops@example.com" } } });
    expect(sweep().get("channel-message-email-default")?.state).toBe("active");
  });
});

describe("reconcileChannelProvidersOnce -- metadata redaction", () => {
  /**
   * manifestJson is operator-visible through flow.providers.list, so the sweep
   * copies the channel's config block into it with anything that looks like a
   * credential replaced. The match is a case-insensitive SUBSTRING, which is why
   * `botToken` and `smtpPassword` go too.
   */
  it("redacts every key that looks like a credential, at any depth", () => {
    writeConfig({
      channels: {
        telegram: {
          accounts: {
            main: {
              botToken: "123:ABC",
              API_KEY: "ak_live",
              Passwd: "hunter2",
              bearerToken: "bt",
              inbound: { imap: { user: "ops@example.com", smtpPassword: "pw" } },
              endpoints: [{ secret: "s1" }, { host: "mail.example.com" }],
            },
          },
        },
      },
    });
    const metadata = metadataOf(sweep().get("channel-message-telegram-main"));
    expect(metadata).toMatchObject({
      botToken: "[redacted]",
      API_KEY: "[redacted]",
      Passwd: "[redacted]",
      bearerToken: "[redacted]",
      inbound: { imap: { user: "ops@example.com", smtpPassword: "[redacted]" } },
      endpoints: [{ secret: "[redacted]" }, { host: "mail.example.com" }],
    });
  });

  it("passes innocent values through verbatim, types intact", () => {
    writeConfig({
      channels: {
        slack: {
          accounts: {
            acme: { workspace: "acme", port: 993, tls: true, aliases: ["a", "b"], note: null },
          },
        },
      },
    });
    expect(metadataOf(sweep().get("channel-message-slack-acme"))).toMatchObject({
      workspace: "acme",
      port: 993,
      tls: true,
      aliases: ["a", "b"],
      note: null,
    });
  });
});

describe("reconcileChannelProvidersOnce -- the contact-channel hint", () => {
  function seedEmailContact(address: string): string {
    const contact = createContact({ displayName: "Frank", kind: "external" });
    return addChannel({ contactId: contact.id, channel: "email", address }).id;
  }

  /**
   * A soft pointer, never routing: it lets a UI say "this provider serves
   * Frank's email" without anyone wiring a hard foreign key.
   */
  it("points at the contact channel matching a top-level address", () => {
    const channelId = seedEmailContact("frank@example.com");
    writeConfig({ channels: { email: { address: " frank@example.com " } } });
    expect(metadataOf(sweep().get("channel-message-email-default")).contactChannelIdHint).toBe(
      channelId,
    );
  });

  /** Falls back to the IMAP user, which survives redaction while its password does not. */
  it("falls back to inbound.imap.user when there is no top-level address", () => {
    const channelId = seedEmailContact("frank@example.com");
    writeConfig({
      channels: {
        email: {
          accounts: { work: { inbound: { imap: { user: "frank@example.com", password: "pw" } } } },
        },
      },
    });
    const metadata = metadataOf(sweep().get("channel-message-email-work"));
    expect(metadata.contactChannelIdHint).toBe(channelId);
    expect((metadata.inbound as { imap: Record<string, unknown> }).imap.password).toBe(
      "[redacted]",
    );
  });

  it("adds no hint key when no contact holds the address", () => {
    writeConfig({ channels: { email: { address: "nobody@example.com" } } });
    expect(metadataOf(sweep().get("channel-message-email-default"))).not.toHaveProperty(
      "contactChannelIdHint",
    );
  });

  /** Address grammar is channel-specific; only email is understood today. */
  it("adds no hint for a non-email channel carrying an address", () => {
    seedEmailContact("frank@example.com");
    writeConfig({ channels: { telegram: { address: "frank@example.com" } } });
    expect(metadataOf(sweep().get("channel-message-telegram-default"))).not.toHaveProperty(
      "contactChannelIdHint",
    );
  });
});

describe("reconcileChannelProvidersOnce -- soft-disabling an absent account", () => {
  it("disables a row whose account left the config, and keeps it", () => {
    writeConfig({ channels: { telegram: { accounts: { main: {}, retired: {} } } } });
    expect(sweep().size).toBe(2);

    writeConfig({ channels: { telegram: { accounts: { main: {} } } } });
    const rows = sweep();
    expect(rows.size).toBe(2); // history of trigger fires still points at a real row
    expect(rows.get("channel-message-telegram-retired")).toMatchObject({
      state: "disabled",
      lastError: "Channel adapter no longer present in 1p.json",
    });
    expect(rows.get("channel-message-telegram-main")?.state).toBe("active");
  });

  /**
   * The soft-disable enumerates `managedBy = 'channel-adapter'` and nothing
   * else. A compiled-artifact provider is absent from every config sweep by
   * definition, so if the family filter were dropped the sweep would disable
   * every cron, poller and webhook provider in the store on its first tick.
   */
  it("leaves a compiled-artifact row alone, config or no config", () => {
    seedCompiledArtifactProvider("flow_provider_cron_daily");
    writeConfig({ channels: { telegram: { accounts: { main: {} } } } });
    sweep();
    expect(listFlowProvidersByManagedBy("compiled-artifact")).toMatchObject([
      { id: "flow_provider_cron_daily", state: "active", lastError: null },
    ]);

    writeConfig({ channels: {} });
    sweep();
    expect(listFlowProvidersByManagedBy("compiled-artifact")).toMatchObject([
      { id: "flow_provider_cron_daily", state: "active", lastError: null },
    ]);
  });

  /**
   * `row.state !== "disabled"` is the guard: a row that is already soft-disabled
   * must not be rewritten on every one of the 1,440 sweeps a day, or its
   * updatedAt becomes a clock rather than a fact. Same reasoning as the
   * converged-write guard on the upsert.
   */
  it("does not rewrite an absent row that is already disabled", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-30T09:00:00.000Z"));
    writeConfig({ channels: { telegram: { accounts: { main: {}, retired: {} } } } });
    sweep();

    writeConfig({ channels: { telegram: { accounts: { main: {} } } } });
    vi.setSystemTime(new Date("2026-08-30T09:01:00.000Z"));
    const disabledAt = sweep().get("channel-message-telegram-retired")?.updatedAt;
    expect(disabledAt).toBe("2026-08-30T09:01:00.000Z");

    vi.setSystemTime(new Date("2026-08-30T09:02:00.000Z"));
    expect(sweep().get("channel-message-telegram-retired")?.updatedAt).toBe(disabledAt);
  });
});

describe("reconcileChannelProvidersOnce -- convergence", () => {
  /**
   * The guard from 58e39bb3d. A sweep runs every 60 seconds and at the top of
   * every flow.providers.list; if an unchanged row were rewritten each time, the
   * "Updated" column in the Triggers UI would report the sweep's clock instead
   * of the last real change.
   */
  it("writes nothing on a second sweep over an unchanged config", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-30T09:00:00.000Z"));
    writeConfig({ channels: { telegram: { accounts: { main: { note: "first" } } } } });
    const first = sweep().get("channel-message-telegram-main");
    expect(first?.updatedAt).toBe("2026-08-30T09:00:00.000Z");

    vi.setSystemTime(new Date("2026-08-30T09:05:00.000Z"));
    expect(sweep().get("channel-message-telegram-main")?.updatedAt).toBe(first?.updatedAt);
  });

  /**
   * The control the convergence pin needs: the SAME row in the SAME store does
   * move when the config actually changes, so "updatedAt did not move" above is
   * a converged write and not a store that stopped accepting writes.
   */
  it("control: a changed account IS written, and updatedAt moves", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-30T09:00:00.000Z"));
    writeConfig({ channels: { telegram: { accounts: { main: { note: "first" } } } } });
    expect(sweep().get("channel-message-telegram-main")?.updatedAt).toBe(
      "2026-08-30T09:00:00.000Z",
    );

    vi.setSystemTime(new Date("2026-08-30T09:05:00.000Z"));
    writeConfig({ channels: { telegram: { accounts: { main: { note: "second" } } } } });
    const changed = sweep().get("channel-message-telegram-main");
    expect(changed?.updatedAt).toBe("2026-08-30T09:05:00.000Z");
    expect(metadataOf(changed).note).toBe("second");
  });

  /**
   * Disabling and re-enabling is a state change on the same row, not a new row,
   * and the original approval survives the round trip: `approvedAt`/`approvedBy`
   * are sticky on the upsert.
   */
  it("keeps the first approval across a disable and re-enable", () => {
    writeConfig({ channels: { telegram: { accounts: { main: {} } } } });
    const approvedAt = sweep().get("channel-message-telegram-main")?.approvedAt;
    expect(approvedAt).toEqual(expect.any(String));

    writeConfig({ channels: { telegram: { enabled: false, accounts: { main: {} } } } });
    expect(sweep().get("channel-message-telegram-main")?.approvedAt).toBe(approvedAt);

    writeConfig({ channels: { telegram: { accounts: { main: {} } } } });
    const row = sweep().get("channel-message-telegram-main");
    expect(row?.state).toBe("active");
    expect(row?.approvedAt).toBe(approvedAt);
  });

  /** Channel rows are workspace-agnostic: one Telegram bot serves every flow. */
  it("stamps the workspace-agnostic sentinel on every row it writes", () => {
    writeConfig({ channels: { telegram: {}, slack: { accounts: { acme: {} } } } });
    for (const row of sweep().values()) expect(row.workspaceId).toBe("*");
  });

  /**
   * The config file is the single source of truth for these rows. An operator
   * who flips one straight in the store gets it flipped back on the next sweep;
   * the supported route is `setChannelAdapterEnabled`, which edits the config.
   */
  it("puts a row edited out of band back the way the config says", () => {
    writeConfig({ channels: { telegram: { accounts: { main: {} } } } });
    sweep();
    const before = getFlowProvider("channel-message-telegram-main");
    upsertChannelAdapterProvider({ ...before!, state: "disabled" });
    expect(getFlowProvider("channel-message-telegram-main")?.state).toBe("disabled");
    reconcileChannelProvidersOnce();
    expect(getFlowProvider("channel-message-telegram-main")?.state).toBe("active");
  });
});
