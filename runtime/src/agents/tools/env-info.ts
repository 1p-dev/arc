/**
 * env_info -- a debug tool that surfaces the SAFE, non-secret environment of
 * this runtime instance: its public URL (which reveals the tenant), the
 * PaaS-provided instance metadata when present, and the build version. It is
 * retained as an approved target for explicitly narrowed dynamic aliases; role
 * policy intentionally does not expose it as a direct agent tool.
 *
 * SECURITY -- read before adding a field. This returns a STRICT, hardcoded
 * allowlist of non-sensitive values. It must NEVER read or echo arbitrary
 * `process.env`: tokens, API keys, JWT/HMAC secrets, passwords, runtime tokens
 * and the like must never reach an agent or a chat. There is no passthrough --
 * every returned field is named explicitly below, and adding one is a
 * deliberate decision that the value is safe to expose. Keep it that way.
 *
 * Reuses the canonical accessors (`getPublicBaseUrl`, `getBuildInfo`) rather
 * than re-reading env, so this never drifts from how the rest of the runtime
 * resolves its public URL / version.
 */

import { getPublicBaseUrl } from "../../flowdown/runtime/capabilities.js";
import { getPlayerOneBuildInfo as getBuildInfo } from "../../platform/build-info.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

/** Trimmed env value, or null when unset/blank. */
function env(key: string): string | null {
  const v = process.env[key]?.trim();
  return v ? v : null;
}

export function createEnvInfoTool() {
  return {
    name: "env_info",
    label: "Instance / environment info",
    description:
      "Internal alias target returning a fixed allowlist of instance facts: public URL, PaaS instance id/domain/plan when set, and build version. Not intended for direct agent loading. Never returns secrets, tokens, keys, or arbitrary environment. No params.",
    parameters: { type: "object", properties: {} },
    async execute(_id: string, _params: Record<string, unknown>) {
      try {
        // The externally-reachable base URL of this runtime -- the single thing
        // that identifies the tenant ("the URL shows us their instance").
        const publicUrl = getPublicBaseUrl();
        let domainFromUrl: string | null = null;
        if (publicUrl) {
          try {
            domainFromUrl = new URL(publicUrl).host;
          } catch {
            /* malformed PLAYER_ONE_PUBLIC_URL -- leave the derived domain null */
          }
        }

        const build = getBuildInfo();

        // PaaS-provided instance metadata (ops/deploy/.env.example "set by PaaS").
        // Present only on hosted tenants; absent in local/dev. Non-secret.
        const instanceId = env("INSTANCE_ID");
        const instanceDomain = env("INSTANCE_DOMAIN") ?? domainFromUrl;
        const instancePlan = env("INSTANCE_PLAN");

        return ok({
          publicUrl: publicUrl ?? null,
          instanceDomain,
          instanceId,
          instancePlan,
          version: build.version,
          commit: build.commit,
          note: publicUrl
            ? "publicUrl is the tenant's externally-reachable address and identifies this instance. instanceDomain/instanceId/instancePlan come from PaaS env and may be absent (null) on dev or un-provisioned hosts. There is no agencyId/userId on the tenant side. Safe allowlist only -- no secrets are exposed."
            : "PLAYER_ONE_PUBLIC_URL is not set on this gateway, so the public URL is unknown -- if you need the page/instance, ask the user to copy the address from their browser bar. Safe allowlist only -- no secrets are exposed.",
        });
      } catch (e) {
        return err("env_info_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
}
