/**
 * What is left of the plugin's voice registrar: the two things only a plugin
 * can supply.
 *
 * The thirteen `voice.*` handlers are core now and their contract is pinned
 * beside them in `easyclaw/src/gateway/server-methods/voice.rpc.test.ts`. This
 * file covers the invisible prime RUNNER, which needs `api.runtime.subagent`,
 * and the tunnel's boot call. The runner's three outcomes are the ones a caller
 * sees as "the call would not start", so each carries its own message.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { configureVoicePrimeRuntime, ensureVoiceTunnel } = vi.hoisted(() => ({
  configureVoicePrimeRuntime: vi.fn(),
  ensureVoiceTunnel: vi.fn(),
}));

vi.mock("easy/plugin-sdk/easy-voice", () => ({
  configureVoicePrimeRuntime,
  ensureVoiceTunnel,
}));

import { installVoiceTunnelAndRpcs } from "../../plugin/src/rpc/voice.js";

const logger = { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() };

function install(waitResult: Record<string, unknown> = { status: "ok" }) {
  const run = vi.fn().mockResolvedValue({ runId: "voice-prime-run" });
  const waitForRun = vi.fn().mockResolvedValue(waitResult);
  installVoiceTunnelAndRpcs({
    logger,
    runtime: { subagent: { run, waitForRun } },
  } as never);
  const runPrime = configureVoicePrimeRuntime.mock.calls[0]?.[0];
  if (!runPrime) throw new Error("voice prime runtime was not configured");
  return { run, waitForRun, runPrime };
}

describe("the plugin's voice registrar", () => {
  beforeEach(() => {
    configureVoicePrimeRuntime.mockReset();
    ensureVoiceTunnel.mockReset();
  });

  it("brings the tunnel up with the plugin's logger, at plugin boot", () => {
    install();
    // The boot log's `[voice-tunnel] client created ...` line comes from this
    // logger, which is why the logger is passed rather than resolved.
    expect(ensureVoiceTunnel).toHaveBeenCalledWith(logger);
  });

  it("waits for the hidden preparation run before the call can continue", async () => {
    const { run, waitForRun, runPrime } = install();

    await expect(runPrime({ sessionKey: "agent:main:aa:voice-test" })).resolves.toEqual({
      runId: "voice-prime-run",
    });

    expect(run).toHaveBeenCalledWith({ sessionKey: "agent:main:aa:voice-test" });
    expect(waitForRun).toHaveBeenCalledWith({ runId: "voice-prime-run", timeoutMs: 90_000 });
  });

  it("surfaces a failed hidden preparation run before audio starts", async () => {
    const { runPrime } = install({
      status: "error",
      error: "Typed voice preparation is unavailable for this runtime.",
    });
    await expect(runPrime({ sessionKey: "k" })).rejects.toThrow(
      "Typed voice preparation is unavailable for this runtime.",
    );
  });

  it("tells the caller to try again when the preparation run times out", async () => {
    const { runPrime } = install({ status: "timeout" });
    await expect(runPrime({ sessionKey: "k" })).rejects.toThrow(
      "Voice call preparation timed out. Please try starting the call again.",
    );
  });

  it("falls back to a generic message when a failure carries no reason", async () => {
    const { runPrime } = install({ status: "error", error: "" });
    await expect(runPrime({ sessionKey: "k" })).rejects.toThrow(
      "Voice call preparation failed.",
    );
  });
});
