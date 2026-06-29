import type { OpenClawConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveApiKeyForProvider } from "./model-auth.js";

const log = createSubsystemLogger("agents/harness-spawn-env");

/**
 * Per-harness environment to inject into the acpx harness spawn, applied AFTER acpx's
 * provider-auth strip (which removes GEMINI_API_KEY/OPENAI_API_KEY/... so a tenant's
 * model key can't leak into a harness). This lets us re-inject a harness's OWN
 * provider credential.
 *
 * Only the **gemini** harness needs it: Google's gemini-cli OAuth is sunset +
 * account-ban-risky (engram 2026-06-29-google-gemini-cli-oauth-not-first-class-chat),
 * so gemini authenticates via the official **Gemini API key** -- `GEMINI_API_KEY`
 * resolved from the `google` provider's auth profile (inline key or secretRef, via the
 * canonical resolver) -- plus `GEMINI_CLI_TRUST_WORKSPACE=true` (headless gemini aborts
 * on the trusted-folder gate without it).
 *
 * File-credential harnesses (claude/codex) authenticate from their on-disk login and
 * return `{}` here. Best-effort: never throws; a missing/non-api-key google profile
 * yields just the trust flag (so the harness can still surface a clear auth error).
 */
export async function resolveHarnessSpawnEnv(
  harness: string,
  opts?: { cfg?: OpenClawConfig; agentDir?: string },
): Promise<Record<string, string>> {
  if (harness !== "gemini") {
    return {};
  }
  const env: Record<string, string> = { GEMINI_CLI_TRUST_WORKSPACE: "true" };
  try {
    const resolved = await resolveApiKeyForProvider({
      provider: "google",
      cfg: opts?.cfg,
      agentDir: opts?.agentDir,
    });
    if (resolved?.apiKey && resolved.mode === "api-key") {
      env.GEMINI_API_KEY = resolved.apiKey;
    } else {
      log.info("gemini harness spawn: no google api-key profile; GEMINI_API_KEY unset", {
        mode: resolved?.mode,
      });
    }
  } catch (err) {
    log.info("gemini harness spawn: google api-key resolve failed (continuing)", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return env;
}
