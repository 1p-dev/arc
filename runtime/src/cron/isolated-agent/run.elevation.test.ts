/**
 * A scheduled run resolves elevation from the job's owner.
 *
 * Before this, `runCronIsolatedAgentTurn` passed no `bashElevated` at all, so
 * every scheduled run reached `exec` with the decision undefined: an agent's
 * own elevation default never applied and an explicit `elevated: true` was
 * refused as unresolved. A tenant reported it as "the isolated cron session
 * doesn't inherit host shell access".
 *
 * The grant is the operator's existing `tools.elevated.allowFrom` entry for the
 * owner's channel, so these pin both directions: the owner's identity carries
 * the decision in, and everything the owner cannot be read off stays exactly as
 * it was.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../../agents/test-helpers/fast-coding-tools.js";
import { createJob } from "../service/jobs.js";
import type { CronServiceState } from "../service/state.js";
import type { CronElevatedMode, CronJob, CronJobCreatedBy } from "../types.js";
import {
  clearFastTestEnv,
  loadRunCronIsolatedAgentTurn,
  logInfoMock,
  resetRunCronIsolatedAgentTurnHarness,
  resolveDeliveryTargetMock,
  restoreFastTestEnv,
  runEmbeddedPiAgentMock,
  runWithModelFallbackMock,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();

const OWNER_SESSION_KEY = "agent:main:telegram:acct-1:direct:12345";

type TestElevatedLevel = "off" | "on" | "ask" | "full";

function makeConfig(allowFrom?: Record<string, string[]>, elevatedDefault?: TestElevatedLevel | null) {
  // `null` means the key is absent, which is the tenant's own shape and the one
  // that falls through to the "on" default.
  const level = elevatedDefault === undefined ? "full" : elevatedDefault;
  return {
    agents: {
      list: [{ id: "main", default: true }],
      defaults: level === null ? {} : { elevatedDefault: level },
    },
    tools: { elevated: { enabled: true, allowFrom: allowFrom ?? { telegram: ["12345"] } } },
  };
}

/**
 * The job goes through `createJob`, the one builder every creation path uses
 * (`cron.add`, the cron tool, `restorePortable`), rather than being written out
 * as a literal here. A literal asserts the call the test made; a run resolves
 * against what the platform STORED, and for a while the two disagreed --
 * `createJob` built the job field by field and dropped `createdBy`, so the
 * owner ladder's first rung was dead on a live tenant while this suite stayed
 * green (0.3.205 N2).
 */
function makeJob(overrides?: {
  sessionKey?: string;
  elevated?: CronElevatedMode;
  createdBy?: CronJobCreatedBy;
}): CronJob {
  const state = {
    deps: { nowMs: () => Date.parse("2026-09-07T10:00:00.000Z") },
  } as unknown as CronServiceState;
  return createJob(state, {
    name: "Elevation Job",
    enabled: true,
    agentId: "main",
    sessionKey: overrides?.sessionKey ?? OWNER_SESSION_KEY,
    ...(overrides?.createdBy ? { createdBy: overrides.createdBy } : {}),
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: {
      kind: "agentTurn",
      message: "run the backup",
      ...(overrides?.elevated ? { elevated: overrides.elevated } : {}),
    },
    delivery: { mode: "none" },
  });
}

function makeParams(overrides?: {
  sessionKey?: string;
  elevated?: CronElevatedMode;
  allowFrom?: Record<string, string[]>;
  elevatedDefault?: TestElevatedLevel | null;
  createdBy?: CronJobCreatedBy;
}) {
  return {
    cfg: makeConfig(overrides?.allowFrom, overrides?.elevatedDefault),
    deps: {} as never,
    job: makeJob(overrides) as never,
    message: "run the backup",
    sessionKey: "cron:elevation-job",
  };
}

function lastBashElevated() {
  return runEmbeddedPiAgentMock.mock.calls.at(-1)?.[0]?.bashElevated;
}

function nextCase() {
  runEmbeddedPiAgentMock.mockClear();
  logInfoMock.mockClear();
}

function lastElevationLog(): string {
  const line = logInfoMock.mock.calls.map((call) => String(call[0])).findLast((text) => text.includes("elevation"));
  return line ?? "";
}

describe("runCronIsolatedAgentTurn elevation", () => {
  let previousFastTestEnv: string | undefined;

  beforeEach(() => {
    previousFastTestEnv = clearFastTestEnv();
    resetRunCronIsolatedAgentTurnHarness();
    resolveDeliveryTargetMock.mockResolvedValue({
      channel: "telegram",
      to: "12345",
      accountId: undefined,
      error: undefined,
    });
    runWithModelFallbackMock.mockImplementation(async ({ provider, model, run }) => {
      const result = await run(provider, model);
      return { result, provider, model, attempts: [] };
    });
  });

  afterEach(() => {
    restoreFastTestEnv(previousFastTestEnv);
  });

  it("carries the owner's resolved elevation at the configured level", async () => {
    await runCronIsolatedAgentTurn(makeParams());

    expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(1);
    // `full` is the agent default, not something the job asked for: the owner's
    // allowFrom entry opens the gate, the agent's own default sets the level.
    // It is also the only level that reaches a scheduled run, being the only
    // one that runs without asking anybody -- the case above is the other side.
    expect(lastBashElevated()).toEqual({
      enabled: true,
      allowed: true,
      defaultLevel: "full",
    });
    expect(lastElevationLog()).toContain("elevation full (owner telegram, sessionKey)");
  });

  it("carries the owner's level verbatim -- an inherited level is availability, not a request", async () => {
    // The 0.3.205 tenant exactly: `allowFrom.webchat: ["*"]`, no
    // `elevatedDefault`, a job made in the dashboard. Until 2026-09-11 the
    // level fell through to `on`, which a scheduled run cannot use (the exec
    // table elevates nothing below `full` that the command did not ask for),
    // so the operator's own scheduled shell commands were gated on their
    // allowlist with nobody to ask. Operator ruling 2026-09-11: a job with no named owner is the operator's. The operator's sender-less identity on an unattended run
    // falls through to `full`; a person on a channel keeps their own level.
    await runCronIsolatedAgentTurn(
      makeParams({
        sessionKey: "agent:main:dashboard:07cdf482-1874-414d-b894-9d999809077f",
        allowFrom: { webchat: ["*"] },
        elevatedDefault: null,
      }),
    );
    expect(lastBashElevated()).toEqual({ enabled: true, allowed: true, defaultLevel: "full" });
    expect(lastElevationLog()).toContain("elevation full (owner webchat, dashboard)");

    // `ask` is the same instruction in the other spelling, and reads the same.
    nextCase();
    await runCronIsolatedAgentTurn(makeParams({ elevatedDefault: "ask" }));
    expect(lastBashElevated()).toEqual({ enabled: true, allowed: true, defaultLevel: "ask" });
    expect(lastElevationLog()).toContain("elevation ask (owner telegram, sessionKey)");

    // A configured level of `off` on an ALLOWED owner still carries: the gates
    // pass, so an explicit request gets the precise "level" refusal rather than
    // a config accusation. It is the job payload's `elevated: "off"` (below)
    // that resolves nothing.
    nextCase();
    await runCronIsolatedAgentTurn(makeParams({ elevatedDefault: "off" }));
    expect(lastBashElevated()).toEqual({ enabled: true, allowed: true, defaultLevel: "off" });
    expect(lastElevationLog()).toContain("elevation off (owner telegram, sessionKey)");
  });

  it("resolves nothing when the job opts out, and runs a job with no owner as the operator's", async () => {
    // The opt-out. Same config, same owner, one payload field.
    await runCronIsolatedAgentTurn(makeParams({ elevated: "off" }));
    expect(lastBashElevated()).toBeUndefined();
    expect(lastElevationLog()).toContain('elevation unresolved (job elevated="off")');

    // A subagent key names no person and no channel, and the job carries no
    // createdBy: every job created before 0.3.205 looks like this. Until
    // 2026-09-11 it resolved nothing, and since 0.3.205 that meant every
    // allowlist miss was refused with "nobody to ask" (an older job). Operator ruling: a job with no named owner is the operator's. The
    // operator is assumed, the job is stamped so the next run reads the owner
    // instead of assuming it, and on this instance -- no allowFrom.webchat
    // written at all -- the operator falls open at `full`.
    nextCase();
    const legacy = makeParams({ sessionKey: "agent:main:subagent:worker-1" });
    expect((legacy.job as { createdBy?: unknown }).createdBy).toBeUndefined();
    const legacyResult = await runCronIsolatedAgentTurn(legacy);
    expect(lastBashElevated()).toEqual({ enabled: true, allowed: true, defaultLevel: "full" });
    expect(lastElevationLog()).toContain(
      "elevation full (owner webchat, operator; no allowFrom.webchat written, operator assumed)",
    );
    expect(lastElevationLog()).toContain("[job named no owner: operator assumed, stamped]");
    // The stamp rides the result: the runner's job is the service's JSON copy
    // (service/ops.ts), so the service writes it onto the stored job.
    expect(legacyResult.ownerAssumed).toEqual({ provider: "webchat", senderId: "operator" });

    // The stamped job on its next run: the owner is read, not assumed.
    nextCase();
    await runCronIsolatedAgentTurn(
      makeParams({
        sessionKey: "agent:main:subagent:worker-1",
        createdBy: { provider: "webchat", senderId: "operator" },
      }),
    );
    expect(lastBashElevated()).toEqual({ enabled: true, allowed: true, defaultLevel: "full" });
    expect(lastElevationLog()).toContain(
      "elevation full (owner webchat, operator; no allowFrom.webchat written, operator assumed)",
    );
    expect(lastElevationLog()).not.toContain("job named no owner");

    // A hardened instance that named its dashboard client is not opened: the
    // assumed operator is sender-less and the written list has no wildcard.
    nextCase();
    await runCronIsolatedAgentTurn(
      makeParams({ sessionKey: "agent:main:subagent:worker-1", allowFrom: { webchat: ["client:abc"] } }),
    );
    expect(lastBashElevated()).toBeUndefined();
    expect(lastElevationLog()).toContain("elevation unresolved (dashboard job: no sender and no webchat wildcard)");

    // A dashboard job names the webchat channel but no sender. Without a
    // wildcard the allow-list has nobody to match, so it stays unresolved
    // rather than reading as a refusal of somebody.
    nextCase();
    await runCronIsolatedAgentTurn(
      makeParams({
        sessionKey: "agent:main:dashboard:07cdf482-1874-414d-b894-9d999809077f",
        allowFrom: { webchat: ["client:abc"] },
      }),
    );
    expect(lastBashElevated()).toBeUndefined();
    expect(lastElevationLog()).toContain("elevation unresolved (dashboard job: no sender and no webchat wildcard)");
  });

  it("resolves a dashboard job through the webchat wildcard, and through createdBy when there is no wildcard", async () => {
    // The tenant's shape: instances are provisioned with
    // tools.elevated {enabled: true, allowFrom: {webchat: ["*"]}}, and a job
    // created in the web UI carries a dashboard session key. The wildcard is an
    // explicit "anyone on this channel", which is the one entry a sender-less
    // identity can answer.
    await runCronIsolatedAgentTurn(
      makeParams({
        sessionKey: "agent:main:dashboard:07cdf482-1874-414d-b894-9d999809077f",
        allowFrom: { webchat: ["*"] },
      }),
    );
    expect(lastBashElevated()).toEqual({ enabled: true, allowed: true, defaultLevel: "full" });
    expect(lastElevationLog()).toContain("elevation full (owner webchat, dashboard)");

    // A hardened instance that named its dashboard client instead of writing a
    // wildcard. The sender only exists because the creating turn stamped it --
    // and it only reaches the run because `createJob` keeps it. With that line
    // missing the job below falls back to the sender-less dashboard reading and
    // resolves nothing against this allow-list, so assert the built job carries
    // the identity before asserting what the run did with it.
    nextCase();
    expect(makeJob({ createdBy: { provider: "webchat", senderId: "client:abc" } }).createdBy).toEqual({
      provider: "webchat",
      senderId: "client:abc",
    });
    await runCronIsolatedAgentTurn(
      makeParams({
        sessionKey: "agent:main:dashboard:07cdf482-1874-414d-b894-9d999809077f",
        allowFrom: { webchat: ["client:abc"] },
        createdBy: { provider: "webchat", senderId: "client:abc" },
      }),
    );
    expect(lastBashElevated()).toEqual({ enabled: true, allowed: true, defaultLevel: "full" });
    expect(lastElevationLog()).toContain("elevation full (owner webchat, createdBy)");
  });
});
