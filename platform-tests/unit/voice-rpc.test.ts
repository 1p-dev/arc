/**
 * The gateway's voice runtime install (`runtime/src/voice/gateway-install.ts`,
 * moved from the plugin's registrar by plugin-migration chunk 23).
 *
 * The thirteen `voice.*` handlers are core and their contract is pinned
 * beside them in `runtime/src/gateway/server-methods/voice.rpc.test.ts`. This
 * file covers the invisible prime RUNNER, which reads the runtime subagent
 * slot through its getter now, and the tunnel call. The runner's three
 * outcomes are the ones a caller sees as "the call would not start", so each
 * carries its own message.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { configureVoicePrimeRuntime, ensureVoiceTunnel, subagentHolder } = vi.hoisted(() => ({
  configureVoicePrimeRuntime: vi.fn(),
  ensureVoiceTunnel: vi.fn(),
  subagentHolder: { current: undefined as unknown },
}));

vi.mock("../../runtime/src/voice/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  configureVoicePrimeRuntime,
}));
vi.mock("../../runtime/src/voice/tunnel-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureVoiceTunnel,
}));
vi.mock("../../runtime/src/plugins/runtime/index.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getGatewaySubagentRuntime: () => subagentHolder.current,
}));

import { installGatewayVoiceRuntime } from "../../runtime/src/voice/gateway-install.js";

const logger = { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() };

/** The call's own signal, which the runner gets beside the run's params; these calls never end. */
const live = () => ({ signal: new AbortController().signal });

function install(waitResult: Record<string, unknown> = { status: "ok" }) {
  const run = vi.fn().mockResolvedValue({ runId: "voice-prime-run" });
  const waitForRun = vi.fn().mockResolvedValue(waitResult);
  subagentHolder.current = { run, waitForRun };
  installGatewayVoiceRuntime(logger);
  const runPrime = configureVoicePrimeRuntime.mock.calls[0]?.[0];
  if (!runPrime) throw new Error("voice prime runtime was not configured");
  return { run, waitForRun, runPrime };
}

describe("the gateway voice runtime install", () => {
  beforeEach(() => {
    configureVoicePrimeRuntime.mockReset();
    ensureVoiceTunnel.mockReset();
  });

  it("brings the tunnel up with the caller's logger", () => {
    install();
    // The boot log's `[voice-tunnel] client created ...` line comes from this
    // logger, which is why the logger is passed rather than resolved.
    expect(ensureVoiceTunnel).toHaveBeenCalledWith(logger);
  });

  it("waits for the hidden preparation run before the call can continue", async () => {
    const { run, waitForRun, runPrime } = install();

    await expect(runPrime({ sessionKey: "agent:main:aa:voice-test" }, live())).resolves.toEqual({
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
    await expect(runPrime({ sessionKey: "k" }, live())).rejects.toThrow(
      "Typed voice preparation is unavailable for this runtime.",
    );
  });

  it("tells the caller to try again when the preparation run times out", async () => {
    const { runPrime } = install({ status: "timeout" });
    await expect(runPrime({ sessionKey: "k" }, live())).rejects.toThrow(
      "Voice call preparation timed out. Please try starting the call again.",
    );
  });

  it("falls back to a generic message when a failure carries no reason", async () => {
    const { runPrime } = install({ status: "error", error: "" });
    await expect(runPrime({ sessionKey: "k" }, live())).rejects.toThrow(
      "Voice call preparation failed.",
    );
  });
});
