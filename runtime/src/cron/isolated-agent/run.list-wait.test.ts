import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearFastTestEnv,
  loadRunCronIsolatedAgentTurn,
  makeCronSession,
  makeCronSessionEntry,
  resolveAgentConfigMock,
  resolveAllowedModelRefMock,
  resolveConfiguredModelRefMock,
  resolveCronSessionMock,
  resetRunCronIsolatedAgentTurnHarness,
  restoreFastTestEnv,
  runWithModelFallbackMock,
  upsertSessionStoreEntryMock,
} from "./run.test-harness.js";

// A scheduled job reads its thinking level from the model catalogue before its run, and the catalogue holds a
// live-list provider's models only once its list is read. So a job that names no level waits for its provider's list
// first; a job that names one reads no catalogue for it, and waits for nothing.
const seen = vi.hoisted(() => ({ steps: [] as string[] }));

vi.mock("../../agents/providers/discovery-cache.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/discovery-cache.js")>()),
  waitForProviderList: async (provider: string) => {
    seen.steps.push(`wait:${provider}`);
  },
}));

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();
// After the harness, which replaces this module with its stand-in.
const { loadModelCatalog } = await import("../../agents/model-catalog.js");

const job = (payload: Record<string, unknown> = {}) =>
  ({
    id: "digest-job",
    name: "Daily Digest",
    schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
    sessionTarget: "isolated",
    payload: { kind: "agentTurn", message: "run daily digest", model: "anthropic/claude-sonnet-4-6", ...payload },
  }) as never;

const params = (payload?: Record<string, unknown>) => ({
  cfg: {},
  deps: {} as never,
  job: job(payload),
  message: "run daily digest",
  sessionKey: "cron:digest",
});

describe("a scheduled job's first run on a provider whose list may not be read yet", () => {
  let previousFastTestEnv: string | undefined;

  beforeEach(() => {
    previousFastTestEnv = clearFastTestEnv();
    resetRunCronIsolatedAgentTurnHarness();
    seen.steps = [];
    vi.mocked(loadModelCatalog).mockImplementation(async () => {
      seen.steps.push("catalogue");
      return [];
    });
    resolveConfiguredModelRefMock.mockReturnValue({ provider: "anthropic", model: "claude-opus-4-6" });
    resolveAllowedModelRefMock.mockReturnValue({ ref: { provider: "anthropic", model: "claude-sonnet-4-6" } });
    resolveAgentConfigMock.mockReturnValue(undefined);
    upsertSessionStoreEntryMock.mockResolvedValue(undefined);
    resolveCronSessionMock.mockReturnValue(
      makeCronSession({
        sessionEntry: { ...makeCronSessionEntry(), model: undefined, modelProvider: undefined },
      }),
    );
    runWithModelFallbackMock.mockRejectedValue(new Error("stop after the thinking level is read"));
  });

  afterEach(() => {
    restoreFastTestEnv(previousFastTestEnv);
  });

  it("waits for the run's provider before the catalogue is read for the level", async () => {
    await runCronIsolatedAgentTurn(params());

    const wait = seen.steps.indexOf("wait:anthropic");
    expect(wait).toBeGreaterThanOrEqual(0);
    expect(seen.steps.indexOf("catalogue", wait)).toBeGreaterThan(wait);
  });

  it("waits for nothing when the job names its level", async () => {
    await runCronIsolatedAgentTurn(params({ thinking: "high" }));

    expect(seen.steps).not.toContain("wait:anthropic");
  });
});
