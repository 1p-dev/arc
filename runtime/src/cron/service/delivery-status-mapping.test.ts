import { describe, expect, it } from "vitest";
import {
  createIsolatedRegressionJob,
  createDefaultIsolatedRunner,
  noopLogger,
} from "../service.issue-regressions.test-helpers.js";
import type { CronJob } from "../types.js";
import { createCronServiceState } from "./state.js";
import { applyJobResult } from "./timer.js";

/**
 * Pins how a run's `delivered` flag becomes the persisted delivery status.
 *
 * The three states are deliberately distinct and the distinction is the whole
 * point of the dispatch contract:
 *
 *   true                        -> "delivered"
 *   false                       -> "not-delivered"
 *   undefined + delivery asked  -> "unknown"
 *   undefined + no delivery     -> "not-requested"
 *
 * So `undefined` may only ever mean "never requested". When a requested
 * delivery that was suppressed before dispatch returned `undefined` instead of
 * `false`, those runs persisted as "unknown" -- the conflated status the cron
 * outcome work set out to remove. dispatchCronDelivery now starts the flag at
 * false once delivery is requested; this is the consumer side of that contract,
 * and it is what makes the fix visible to an operator reading run history.
 */

const startedAt = Date.parse("2026-08-15T09:00:00.000Z");
const endedAt = startedAt + 1_000;

function createState() {
  return createCronServiceState({
    cronEnabled: true,
    storePath: "/tmp/cron-delivery-status-mapping.json",
    log: noopLogger,
    enqueueSystemEvent: () => {},
    requestSentryNow: () => {},
    runIsolatedAgentJob: createDefaultIsolatedRunner(),
  });
}

function createJob(delivery: CronJob["delivery"]): CronJob {
  const job = createIsolatedRegressionJob({
    id: "delivery-status-mapping",
    name: "delivery-status-mapping",
    scheduledAt: startedAt,
    schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
    payload: { kind: "agentTurn", message: "ping" },
    state: { nextRunAtMs: startedAt - 1_000, runningAtMs: startedAt - 500 },
  });
  // The shared helper hardcodes an announce delivery and ignores extra params,
  // so set the mode under test on the returned job.
  job.delivery = delivery;
  return job;
}

function applyDelivered(delivery: CronJob["delivery"], delivered: boolean | undefined) {
  const job = createJob(delivery);
  applyJobResult(createState(), job, {
    status: "ok",
    delivered,
    // The delivery status under test is read off `delivered`; the outcome is
    // kept consistent with it so the fixture is not a shape the runtime
    // never produces.
    deliveryOutcome: delivered === true ? "delivered" : delivered === false ? "missed" : "not-requested",
    startedAt,
    endedAt,
  });
  return job.state.lastDeliveryStatus;
}

const ANNOUNCE: CronJob["delivery"] = { mode: "announce", channel: "telegram", to: "123" };

describe("cron delivery status mapping", () => {
  it("records a completed delivery as delivered", () => {
    expect(applyDelivered(ANNOUNCE, true)).toBe("delivered");
  });

  it("records an explicit miss as not-delivered", () => {
    // A requested delivery suppressed before dispatch arrives here as false.
    // If it ever arrives as undefined again, the next case turns it into
    // "unknown" and the operator loses the distinction.
    expect(applyDelivered(ANNOUNCE, false)).toBe("not-delivered");
  });

  it("records a requested delivery with no state at all as unknown", () => {
    expect(applyDelivered(ANNOUNCE, undefined)).toBe("unknown");
  });

  it("records a job that never asked for delivery as not-requested", () => {
    expect(applyDelivered({ mode: "none" }, undefined)).toBe("not-requested");
  });

  it("keeps the four outcomes distinct", () => {
    // The mapping is only useful while every state is separable; collapsing any
    // two is the regression this file exists to catch.
    const outcomes = [
      applyDelivered(ANNOUNCE, true),
      applyDelivered(ANNOUNCE, false),
      applyDelivered(ANNOUNCE, undefined),
      applyDelivered({ mode: "none" }, undefined),
    ];
    expect(new Set(outcomes).size).toBe(4);
  });
});
