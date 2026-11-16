import { beforeEach, describe, expect, it, vi } from "vitest";
import { judgeProbeHandlers } from "./judge-probe.js";

const mocks = vi.hoisted(() => ({
  probeJudgementModel: vi.fn(),
}));

vi.mock("../../judge/probe.js", () => ({ probeJudgementModel: mocks.probeJudgementModel }));
vi.mock("../../config/config.js", () => ({ loadConfig: () => ({}) }));
vi.mock("../../agents/agent-paths.js", () => ({ resolvePlayerOneCodingAgentDir: () => "/tmp/agent-dir" }));

type Result = { ok: boolean; payload?: unknown; error?: { message?: string } };

async function invoke(params: Record<string, unknown>) {
  let result: Result | undefined;
  await judgeProbeHandlers["judge.probe"]({
    params,
    respond: (ok: boolean, payload?: unknown, error?: unknown) => {
      result = { ok, payload, error } as Result;
    },
  } as never);
  if (!result) {
    throw new Error("handler did not respond");
  }
  return result;
}

beforeEach(() => {
  mocks.probeJudgementModel.mockReset();
});

describe("judge.probe", () => {
  it("probes the named decision model and answers its result", async () => {
    const probed = { ok: true, provider: "typesafe", model: "jev-1.13.0", latencyMs: 212, yes: 0.98 };
    mocks.probeJudgementModel.mockResolvedValue(probed);
    const result = await invoke({ provider: "typesafe", model: " jev-1.13.0 " });
    expect(result).toMatchObject({ ok: true, payload: { result: probed } });
    expect(mocks.probeJudgementModel).toHaveBeenCalledWith({
      provider: "typesafe",
      model: "jev-1.13.0",
      cfg: {},
      agentDir: "/tmp/agent-dir",
    });
  });

  it("answers a model's failure as a result, not as an error, so the page can show it", async () => {
    const failed = {
      ok: false,
      provider: "typesafe",
      model: "jev-1.13.0",
      kind: "auth",
      message: "refused",
      latencyMs: 90,
    };
    mocks.probeJudgementModel.mockResolvedValue(failed);
    const result = await invoke({ provider: "typesafe", model: "jev-1.13.0" });
    expect(result).toMatchObject({ ok: true, payload: { result: failed } });
  });

  it("refuses a request that names no provider or no model, before any call", async () => {
    expect(await invoke({ provider: "typesafe" })).toMatchObject({ ok: false });
    expect(await invoke({ model: "jev-1.13.0" })).toMatchObject({ ok: false });
    expect(mocks.probeJudgementModel).not.toHaveBeenCalled();
  });

  it("refuses a provider the judge has no adapter for, and a model id that is not one", async () => {
    expect(await invoke({ provider: "anthropic", model: "claude" })).toMatchObject({
      ok: false,
      error: { message: "judge.probe provider is not a decision model provider" },
    });
    expect(await invoke({ provider: "typesafe", model: "two words" })).toMatchObject({ ok: false });
    expect(await invoke({ provider: "typesafe", model: "x".repeat(201) })).toMatchObject({ ok: false });
    expect(mocks.probeJudgementModel).not.toHaveBeenCalled();
  });

  it("redacts a secret out of an unexpected failure", async () => {
    const secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"; // secret-scan-ok: made up, redacted by the code under test
    mocks.probeJudgementModel.mockRejectedValue(new Error(`config failed: ${secret}`));
    const result = await invoke({ provider: "typesafe", model: "jev-1.13.0" });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result.error)).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
  });
});
