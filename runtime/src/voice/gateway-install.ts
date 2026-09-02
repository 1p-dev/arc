import { getGatewaySubagentRuntime } from "../plugins/runtime/index.js";
import { configureVoicePrimeRuntime } from "./sessions.js";
import { ensureVoiceTunnel } from "./tunnel-runtime.js";

/**
 * The two halves of voice wiring that used to be the plugin's
 * (`plugin/src/rpc/voice.ts`, retired by plugin-migration chunk 23):
 *
 * 1. The invisible prime that starts a call needs the subagent runtime. The
 *    plugin held it as `api.runtime.subagent`; the gateway reads the same
 *    process-global slot through `getGatewaySubagentRuntime()` -- the very
 *    runtime those api proxies late-bound to, so the runner is unchanged. The
 *    call registry keeps EVERY candidate runner and prefers the one that
 *    works, because a hook-only evaluation registering later must not
 *    displace a gateway-bound one (2026-07-15); the gateway's runner
 *    registers through the same registry.
 * 2. The tunnel. It was created at plugin boot (before listen); it is created
 *    in the sidecar step now (just after listen) -- flagged with the move:
 *    nothing in-process orders against it, calls arrive only after listen,
 *    and the boot log records it one line later than before.
 */

const VOICE_PRIME_TIMEOUT_MS = 90_000;

export function installGatewayVoiceRuntime(logger: {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
}): void {
  configureVoicePrimeRuntime(async (params) => {
    const subagent = getGatewaySubagentRuntime();
    const { runId } = await subagent.run(params);
    const completion = await subagent.waitForRun({
      runId,
      timeoutMs: VOICE_PRIME_TIMEOUT_MS,
    });
    if (completion.status === "ok") {
      return { runId };
    }
    if (completion.status === "timeout") {
      throw new Error("Voice call preparation timed out. Please try starting the call again.");
    }
    throw new Error(completion.error || "Voice call preparation failed.");
  });

  ensureVoiceTunnel(logger);
}
