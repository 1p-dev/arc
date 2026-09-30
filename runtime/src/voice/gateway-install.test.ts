import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The gateway's prime runner stops the call's prime turn when the call ends
 * first (#903). Before, a call that ended in its first second left its prime
 * running for up to the runner's 90 s, and the runner kept waiting for it.
 */

const { abortGatewayAgentRun, configureVoicePrimeRuntime, ensureVoiceTunnel, subagent } = vi.hoisted(() => ({
  abortGatewayAgentRun: vi.fn(),
  configureVoicePrimeRuntime: vi.fn(),
  ensureVoiceTunnel: vi.fn(),
  subagent: { run: vi.fn(), waitForRun: vi.fn() },
}));

vi.mock("../gateway/server-plugins.js", () => ({ abortGatewayAgentRun }));
vi.mock("../plugins/runtime/index.js", () => ({ getGatewaySubagentRuntime: () => subagent }));
vi.mock("./sessions.js", () => ({ configureVoicePrimeRuntime }));
vi.mock("./tunnel-runtime.js", () => ({ ensureVoiceTunnel }));

import { installGatewayVoiceRuntime } from "./gateway-install.js";

type Runner = (params: { sessionKey: string }, options: { signal: AbortSignal }) => Promise<{ runId: string }>;

function installedRunner(): Runner {
  installGatewayVoiceRuntime({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });
  const runner = configureVoicePrimeRuntime.mock.calls.at(-1)?.[0] as Runner | undefined;
  if (!runner) {
    throw new Error("no prime runner was configured");
  }
  return runner;
}

const params = { sessionKey: "agent:main:aa:voice-prime" };

describe("the gateway's voice prime runner", () => {
  beforeEach(() => {
    abortGatewayAgentRun.mockReset().mockReturnValue(true);
    configureVoicePrimeRuntime.mockReset();
    subagent.run.mockReset().mockResolvedValue({ runId: "prime-run-1" });
    subagent.waitForRun.mockReset();
  });

  it("stops the prime turn when the call ends, without waiting for it", async () => {
    // The turn would run on well past the call.
    subagent.waitForRun.mockReturnValue(new Promise(() => {}));
    const controller = new AbortController();

    const priming = installedRunner()(params, { signal: controller.signal });
    await vi.waitFor(() => expect(subagent.waitForRun).toHaveBeenCalledOnce());
    controller.abort();

    await expect(priming).rejects.toThrow("The voice call ended before it was ready.");
    expect(abortGatewayAgentRun).toHaveBeenCalledWith({
      runId: "prime-run-1",
      stopReason: "voice call ended",
      abortReason: "voice_call_ended",
    });
  });

  it("stops a prime whose call ended while it was being dispatched", async () => {
    subagent.waitForRun.mockReturnValue(new Promise(() => {}));
    const controller = new AbortController();
    controller.abort();

    await expect(installedRunner()(params, { signal: controller.signal })).rejects.toThrow(
      "The voice call ended before it was ready.",
    );
    expect(abortGatewayAgentRun).toHaveBeenCalledWith(expect.objectContaining({ runId: "prime-run-1" }));
  });

  it("answers as before when the prime finishes first, and stops nothing afterwards", async () => {
    subagent.waitForRun.mockResolvedValue({ status: "ok" });
    const controller = new AbortController();

    await expect(installedRunner()(params, { signal: controller.signal })).resolves.toEqual({ runId: "prime-run-1" });
    controller.abort();
    expect(abortGatewayAgentRun).not.toHaveBeenCalled();
  });

  it("still reports a prime that timed out on its own", async () => {
    subagent.waitForRun.mockResolvedValue({ status: "timeout" });
    await expect(installedRunner()(params, { signal: new AbortController().signal })).rejects.toThrow(
      "Voice call preparation timed out",
    );
    expect(abortGatewayAgentRun).not.toHaveBeenCalled();
  });
});
