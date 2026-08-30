/**
 * The `tools` phase of `before_prompt_build`: gathers the visibility inputs
 * the gateway's decider takes, plus the jail floor for a sandboxed agent.
 * Decides nothing. Split out of builder-hook.ts (plugin-migration chunk 22,
 * the large-file ruling), body verbatim by line range; the closure's captures
 * are the parameters.
 */
import * as nodeFs from "node:fs";
import { resolveEasyConfigPath } from "../../canon/paths.js";
import { readAgentEntryFile } from "../../config/agent-files.js";
import { getPromptConfigCached } from "../prompt-config/config.js";
import { resolveRoleHint } from "../prompt-config/roles.js";
import { resolveAgentWorkspaceDirSync } from "../registry/agent-workspace.js";
import { isAgentSandboxed } from "../sandbox/sandboxed-agents.js";
import { gatherToolVisibilityTurnInputs } from "../tools/policy/turn-visibility.js";

const getConfigPath = resolveEasyConfigPath;

export async function buildToolsPhaseResult(params: {
  agentId: string;
  sessionKey: string;
  runtimeConfig: any;
  ctx: any;
}): Promise<Record<string, unknown>> {
  const { agentId, sessionKey, runtimeConfig, ctx } = params;
  try {
    const agentEntry = (runtimeConfig?.agents?.list ?? []).find(
      (a: any) => a.id === agentId || (a.default && agentId === "main"),
    );
    const workspaceDir = resolveAgentWorkspaceDirSync(agentId, {
      runtimeWorkspaceDir: ctx.workspaceDir,
      config: runtimeConfig,
    });
    const promptConfig = await getPromptConfigCached(workspaceDir, resolveRoleHint(agentId));

    // Loaded tools live on SessionEntry.loadedTools (G1 patch
    // fa8aca5b5a). The session record persists across gateway
    // restarts and forks, so the old transcript self-heal path
    // is no longer needed -- the store is the source of truth.

    // Sandboxed (jailed) agents: advertise the actual jail allowlist, not a
    // role kernel. The tools phase used to call resolveToolVisibility WITHOUT
    // isSandbox, so getEffectiveToolsConfig took the non-sandbox branch and
    // returned the WORKER_TOOL_KERNEL; EasyClaw then intersects that with the
    // jail-filtered constructed tools (attempt.ts baseTools step), leaving a
    // jailed agent with only [read, save_memory] -- its own sandbox_ tools
    // and most builtins never reached the model. Source `allow` from the
    // persisted jail floor (agents.list[].tools.sandbox.tools.allow, else the
    // global default, minus deny) unioned with this agent's targeted
    // sandbox_ dynamics. Fail-closed: EasyClaw only keeps names also in the
    // jail-filtered constructed array, and dispatch is independently gated by
    // isToolReachableBySandboxAgent -- this can never widen the jail.
    // Detect sandbox via the cached helper (reads the COMPOSED config):
    // file-backed agents like a jailed `test` are NOT in the raw
    // ctx.config.agents.list, so agentEntry?.sandbox is undefined there.
    const isSandbox = isAgentSandboxed(agentId);
    const visibilityInputs = gatherToolVisibilityTurnInputs(
      promptConfig,
      agentId,
      sessionKey,
      isSandbox,
    );
    if (isSandbox) {
      // The jail floor lives on the agent's config entry. The tools-phase
      // hook ctx carries NO config (easyclaw builds earlyHookCtx without a
      // config field), so ctx.config is undefined here and composing it
      // can never resolve a file-backed agent -- read the agent's own
      // registration file instead (the same on-disk source
      // isAgentSandboxed composes from). Falls back to the raw entry,
      // then the global default read from disk.
      let sbEntry = agentEntry;
      if (!sbEntry?.tools?.sandbox?.tools?.allow) {
        sbEntry = readAgentEntryFile(agentId) ?? sbEntry;
      }
      const sb = (sbEntry?.tools?.sandbox?.tools ?? {}) as {
        allow?: string[];
        deny?: string[];
      };
      let globalAllow: string[] | undefined = ((runtimeConfig as any)?.tools?.sandbox?.tools ?? {})
        .allow;
      if (!globalAllow && !sb.allow?.length) {
        try {
          const diskConfig = JSON.parse(nodeFs.readFileSync(getConfigPath(), "utf-8"));
          globalAllow = diskConfig?.tools?.sandbox?.tools?.allow;
        } catch {
          /* kernel floor below still guarantees a usable set */
        }
      }
      const persistedAllow = (sb.allow && sb.allow.length > 0 ? sb.allow : globalAllow) ?? [];
      // The jail-floor clamp (kernel filtered to the persisted allowlist
      // with `sandbox_` dynamics kept, unioned with the persisted list,
      // minus deny) is the DECIDER's job: resolveTurnAllowList applies it
      // in the gateway from this floor. EasyClaw's baseTools intersection
      // remains the backstop -- it keeps only names in the jail-filtered
      // constructed array, so the handover can never widen the jail.
      visibilityInputs.sandboxFloor = {
        persistedAllow: [...persistedAllow],
        deny: [...(sb.deny ?? [])],
      };
    }

    // Flow Runtime v4 — when this session has open pending asks
    // (Pattern A injection), the LLM needs the mediator tools
    // attached IMMEDIATELY this turn. The previous attempt to use
    // tools_load + auto-bump failed because the LLM would yield,
    // the bump message would arrive, the LLM would yield again,
    // forever. Force-attaching the schemas the moment an ask is
    // The complete_ask / fail_ask / touch / extend dynamic grant is
    // gone — those tools no longer exist. Ask completion is owned by
    // the dispatcher (which matches real inbound channel messages
    // against pending asks) rather than by the host LLM acting on a
    // PENDING_FLOW_ASKS prompt injection. See
    // planning/flowdown-v5/SKELETON.md § 10.

    return { toolVisibilityInputs: visibilityInputs };
  } catch (err) {
    console.warn(`[tools-visibility] tools phase failed: ${(err as Error).message}`);
    return {};
  }
}
