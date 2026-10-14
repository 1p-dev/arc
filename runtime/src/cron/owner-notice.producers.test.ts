/**
 * The owner notice, driven through the code that actually produces its inputs.
 *
 * The pure tests hand `stepCronOwnerIncident` a shape by hand, so they pin the
 * rule and never exercise the producers. That is how a deliberately
 * stale-dropped delivery came to read as a failure: the rule was right about
 * the shape it was given, and the delivery step gave it a different one. Each
 * case here runs the real `dispatchCronDelivery` (or the real abort
 * classification) and then puts its outcome through a real `applyJobResult`.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  deliverOutboundPayloads: vi.fn(),
}));

vi.mock("../infra/outbound/deliver.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/outbound/deliver.js")>();
  return { ...actual, deliverOutboundPayloads: mocks.deliverOutboundPayloads };
});

const { dispatchCronDelivery } = await import("./isolated-agent/delivery-dispatch.js");
const { abortedRunErrorMessage, abortedRunOutcome } = await import("./service/active-runs.js");
const { CronService } = await import("./service.js");
const { timeoutErrorMessage } = await import("./service/timeout-policy.js");
import type { CronOwnerNotice } from "./owner-notice.js";
import type { CronJob, CronJobCreate, CronRunDeliveryOutcome } from "./types.js";

type CronServiceParams = ConstructorParameters<typeof CronService>[0];
type RunResult = Awaited<ReturnType<NonNullable<CronServiceParams["runIsolatedAgentJob"]>>>;

const noopLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const THREE_HOURS_MS = 3 * 60 * 60_000;

function makeJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: "1667be77",
    name: "Morning triage",
    enabled: true,
    createdAtMs: 0,
    updatedAtMs: 0,
    schedule: { kind: "cron", expr: "0 7 * * *" },
    sessionTarget: "isolated",
    wakeMode: "next-sentry",
    payload: { kind: "agentTurn", message: "triage the inbox" },
    delivery: { mode: "announce", channel: "telegram", to: "19098680" },
    state: {},
    ...overrides,
  } as CronJob;
}

/** Drive the real delivery step and answer with the outcome it settled on. */
async function runDelivery(params: {
  job: CronJob;
  runStartedAt: number;
  deliveryBestEffort?: boolean;
  runSessionId: string;
  /** Unresolvable, the way a multi-channel runtime answers an unpinned job. */
  deliveryTargetError?: string;
}): Promise<{ deliveryOutcome: CronRunDeliveryOutcome; status?: string; errorKind?: string }> {
  const state = await dispatchCronDelivery({
    cfg: {} as never,
    cfgWithAgentDefaults: {} as never,
    deps: {} as never,
    job: params.job,
    agentId: "main",
    agentSessionKey: `agent:main:cron:${params.job.id}`,
    runSessionId: params.runSessionId,
    runStartedAt: params.runStartedAt,
    runEndedAt: params.runStartedAt + 1_000,
    timeoutMs: 600_000,
    resolvedDelivery: params.deliveryTargetError
      ? { ok: false, mode: "explicit", error: new Error(params.deliveryTargetError) }
      : { ok: true, channel: "telegram", to: "19098680", mode: "explicit" },
    deliveryRequested: true,
    skipHeartbeatDelivery: false,
    deliveryBestEffort: params.deliveryBestEffort === true,
    // Takes the direct-send path, which is the one that decides every outcome
    // this test is about.
    deliveryPayloadHasStructuredContent: true,
    deliveryPayloads: [{ text: "12 messages triaged" }],
    synthesizedText: "12 messages triaged",
    summary: "12 messages triaged",
    outputText: "12 messages triaged",
    isAborted: () => false,
    abortReason: () => "aborted",
    withRunSession: (result) => ({ ...result, sessionId: params.runSessionId, sessionKey: "k" }),
  });
  return {
    deliveryOutcome: state.deliveryOutcome,
    status: state.result?.status,
    errorKind: state.result?.errorKind,
  };
}

/** One forced run through the real applyJobResult, answering with the notices. */
async function noticesForRun(result: RunResult, jobOverrides: Partial<CronJobCreate> = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-cron-producers-"));
  const notices: CronOwnerNotice[] = [];
  const cron = new CronService({
    storePath: path.join(dir, "cron", "jobs.json"),
    cronEnabled: true,
    log: noopLogger,
    enqueueSystemEvent: vi.fn(),
    requestSentryNow: vi.fn(),
    runIsolatedAgentJob: async () => result,
    notifyCronJobOwner: async ({ notice }) => {
      notices.push(notice);
      return "accepted";
    },
  });
  await cron.start();
  try {
    const job = await cron.add({
      name: "Morning triage",
      enabled: true,
      schedule: { kind: "every", everyMs: 24 * 60 * 60_000 },
      sessionTarget: "isolated",
      wakeMode: "next-sentry",
      payload: { kind: "agentTurn", message: "triage the inbox" },
      delivery: { mode: "announce", channel: "telegram", to: "19098680" },
      ...jobOverrides,
    } as CronJobCreate);
    await cron.run(job.id, "force");
    await cron.list({ includeDisabled: true });
    return { notices, state: cron.getJob(job.id)?.state };
  } finally {
    cron.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe("owner notice, through the real producers", () => {
  beforeEach(() => {
    mocks.deliverOutboundPayloads.mockReset();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("raises nothing for the stale drop every catch-up after an outage does", async () => {
    // A run that starts more than three hours after its scheduled time drops
    // its delivery on purpose. That is startup catch-up after a node roll or an
    // overnight outage, on every job with a delivery target at once.
    const scheduledAtMs = Date.UTC(2026, 8, 20, 6, 0, 0);
    const { deliveryOutcome } = await runDelivery({
      job: makeJob({ state: { nextRunAtMs: scheduledAtMs } }),
      runStartedAt: scheduledAtMs + THREE_HOURS_MS + 60_000,
      runSessionId: "stale-1",
    });

    expect(deliveryOutcome).toBe("suppressed-stale");
    expect(mocks.deliverOutboundPayloads).not.toHaveBeenCalled();

    const { notices, state } = await noticesForRun({
      status: "ok",
      summary: "12 messages triaged",
      delivered: false,
      deliveryAttempted: true,
      deliveryOutcome,
    });
    expect(notices).toEqual([]);
    expect(state?.ownerIncidentFailures).toBeUndefined();
  });

  it("raises nothing when a best-effort send fails", async () => {
    // `delivery.bestEffort: true` is the documented "send it if you can, raise
    // nothing if you cannot".
    mocks.deliverOutboundPayloads.mockRejectedValue(new Error("telegram: 502 bad gateway"));
    const { deliveryOutcome } = await runDelivery({
      job: makeJob({ delivery: { mode: "announce", channel: "telegram", to: "19098680", bestEffort: true } }),
      runStartedAt: Date.now(),
      deliveryBestEffort: true,
      runSessionId: "best-effort-1",
    });

    expect(deliveryOutcome).toBe("best-effort-missed");

    const { notices } = await noticesForRun(
      { status: "ok", summary: "12 messages triaged", delivered: false, deliveryAttempted: true, deliveryOutcome },
      { delivery: { mode: "announce", channel: "telegram", to: "19098680", bestEffort: true } },
    );
    expect(notices).toEqual([]);
  });

  it("reports a requested delivery that was tried and did not land", async () => {
    mocks.deliverOutboundPayloads.mockResolvedValue([]);
    const { deliveryOutcome } = await runDelivery({
      job: makeJob(),
      runStartedAt: Date.now(),
      runSessionId: "missed-1",
    });

    expect(deliveryOutcome).toBe("missed");
    expect(mocks.deliverOutboundPayloads).toHaveBeenCalled();

    const { notices } = await noticesForRun({
      status: "ok",
      summary: "12 messages triaged",
      delivered: false,
      deliveryAttempted: true,
      deliveryOutcome,
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ outcome: "delivery-failed", failureCount: 1 });
  });

  it("reports a drain abort as a plain failure with no timeout reason", async () => {
    // An abort with no reason of its own is not this run's ceiling firing. The
    // old text said "timed out", which `resolveFailoverReasonFromError` then
    // classified as a timeout and the notice repeated to the owner.
    const aborted = abortedRunOutcome(new DOMException("aborted", "AbortError"));
    expect(aborted.status).toBe("error");
    expect(aborted.errorKind).toBeUndefined();
    expect(aborted.error).toBe(abortedRunErrorMessage());
    expect(aborted.error).not.toContain("timed out");

    const { notices, state } = await noticesForRun({ status: "error", error: aborted.error });
    expect(notices).toHaveLength(1);
    expect(notices[0]?.outcome).toBe("failed");
    expect(notices[0]?.timeoutSeconds).toBeUndefined();
    expect(notices[0]?.reason).not.toBe("timeout");
    expect(state?.lastErrorReason).not.toBe("timeout");
  });

  it("reports a run that had nowhere valid to deliver at all", async () => {
    // The `announce` job on a multi-channel runtime with no channel pinned.
    // The helper resolved a target on every other case, so this branch --
    // the one that settles its outcome inside `failDeliveryTarget` -- was
    // never driven.
    const resolution = await runDelivery({
      job: makeJob(),
      runStartedAt: Date.now(),
      runSessionId: "no-target-1",
      deliveryTargetError: "Channel is required when multiple channels are configured",
    });

    expect(resolution).toMatchObject({ deliveryOutcome: "missed", status: "error", errorKind: "delivery-target" });
    expect(mocks.deliverOutboundPayloads).not.toHaveBeenCalled();

    const { notices } = await noticesForRun({
      status: "error",
      error: "Channel is required when multiple channels are configured",
      errorKind: "delivery-target",
      deliveryOutcome: resolution.deliveryOutcome,
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ outcome: "delivery-failed", failureCount: 1 });
  });

  it("raises nothing when the same unresolvable target is best effort", async () => {
    const resolution = await runDelivery({
      job: makeJob({ delivery: { mode: "announce", channel: "telegram", to: "19098680", bestEffort: true } }),
      runStartedAt: Date.now(),
      deliveryBestEffort: true,
      runSessionId: "no-target-2",
      deliveryTargetError: "Channel is required when multiple channels are configured",
    });

    expect(resolution).toMatchObject({ deliveryOutcome: "best-effort-missed", status: "ok" });

    const { notices } = await noticesForRun(
      { status: "ok", summary: "12 messages triaged", deliveryOutcome: resolution.deliveryOutcome },
      { delivery: { mode: "announce", channel: "telegram", to: "19098680", bestEffort: true } },
    );
    expect(notices).toEqual([]);
  });

  it("still names the ceiling when the ceiling is what fired", async () => {
    const timedOut = abortedRunOutcome(timeoutErrorMessage());
    expect(timedOut).toMatchObject({ status: "error", errorKind: "timeout", error: timeoutErrorMessage() });
  });
});
