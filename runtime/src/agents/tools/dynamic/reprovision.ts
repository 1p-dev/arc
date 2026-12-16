/**
 * Live (no-restart) re-provisioning of a sandboxed agent's tool config.
 *
 * A jailed agent's dispatchable tool set is the persisted allowlist at
 * `agents.list[].tools.sandbox.tools.allow`. Dynamic `sandbox_` tools only
 * enter that allowlist via `applyDynamicTools`, which otherwise runs ONLY at
 * boot (`ensureCoreAgents` -> `resolveAgentTools`). So a tool authored/updated
 * after boot is hot-registered (schema loadable, owner-side `tool_test` works)
 * but the fail-closed invoke gate denies it for the target agent until
 * provisioning re-runs -- which, before this, meant a full runtime restart.
 *
 * This recomputes JUST the named sandboxed agent's tool config and persists it
 * via `mutateConfigFile`, whose atomic write ALSO refreshes the runtime's
 * in-process config snapshot (the snapshot the invoke gate reads). The tool
 * becomes dispatchable live -- no restart, no new session.
 */
import { mutateConfigFile, SKIP_WRITE } from "../../../config/mutate.js";
import { isAgentJailed } from "../../policy/local-resource-principal.js";
import { isEffectiveSandboxActive } from "../../sandbox/sandboxed-agents.js";
import { sameResolvedConfig } from "../policy/agent-groups.js";
import { resolveSandboxAgentTools } from "../policy/sandbox-agent-tools.js";

type Logger = { info: (m: string) => void; warn: (m: string) => void };

/**
 * Recompute + hot-apply a single SANDBOXED agent's tool config in-process.
 *
 * Resolves through `resolveSandboxAgentTools`, the same function the
 * provisioning sweep's `resolveAgentTools` uses -- it lives in the tool layer
 * so this file need not depend on provisioning. It was restated here instead,
 * and the restatement had dropped the jail union, so a live reprovision could
 * narrow an agent the sweep had got right. The `support`-group pin is a hard
 * sandbox invariant, so this can never widen a jailed agent's surface -- it
 * only lands the agent's targeted `sandbox_` tools.
 *
 * Returns false (no-op) for a non-sandbox agent (they discover dynamic tools via
 * `tools_load`, not a fixed allowlist), an absent agent, an unchanged config, or
 * a soft snapshot-refresh failure (still corrected on the next boot).
 */
export async function reprovisionSandboxAgentTools(agentId: string, log?: Logger): Promise<boolean> {
  if (!isAgentJailed(agentId)) {
    return false;
  }
  try {
    const result = await mutateConfigFile(
      (cfg) => {
        const list = (cfg.agents?.list ?? []) as Array<Record<string, any>>;
        const entry = list.find((a) => a?.id === agentId);
        if (!entry || !isEffectiveSandboxActive(entry, cfg.agents?.defaults?.sandbox)) {
          return SKIP_WRITE;
        }
        // Non-negotiable: the `support` group ceiling, the jail union and this
        // agent's targeted dynamic `sandbox_` tools. No stored overrides can
        // widen a jailed agent.
        const target = resolveSandboxAgentTools(agentId);
        if (sameResolvedConfig(entry.tools ?? {}, target)) {
          return SKIP_WRITE;
        }
        entry.tools = target;
        return true;
      },
      { label: "sandbox-tools-reprovision" },
    );
    if (result === SKIP_WRITE) {
      return false;
    }
    log?.info(`agent-reprovision: made dynamic tools live for sandboxed '${agentId}' (no restart)`);
    return true;
  } catch (err) {
    // ConfigRuntimeRefreshError = disk write ok, in-process snapshot refresh
    // failed. Still corrected on the next session/boot, so treat as soft-success
    // and never fail the dynamic-tool create/update over it.
    log?.warn(
      `agent-reprovision: '${agentId}' soft-failed (fixed on next boot): ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

/**
 * Reprovision every SANDBOXED agent a dynamic tool targets (via
 * `availableToAgents`), so a `sandbox_` tool becomes dispatchable live for each.
 * Returns the ids whose config actually changed.
 */
export async function reprovisionSandboxTargets(
  def: { availableToAgents?: string[] },
  log?: Logger,
): Promise<string[]> {
  const changed: string[] = [];
  for (const id of def.availableToAgents ?? []) {
    if (await reprovisionSandboxAgentTools(id, log)) {
      changed.push(id);
    }
  }
  return changed;
}
