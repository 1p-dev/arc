import { resolveDefaultAgentId } from "../agents/agent-scope.js";
import { isRouteBinding, listRouteBindings } from "../config/bindings.js";
import { isConfigWriteConflictError, type PlayerOneConfig } from "../config/config.js";
import { logConfigUpdated } from "../config/logging.js";
import { mutateConfigFile, SKIP_WRITE } from "../config/mutate.js";
import type { AgentRouteBinding } from "../config/types.js";
import { ENGRAM_AGENT_ID } from "../projects/types.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { defaultRuntime } from "../runtime.js";
import { applyAgentBindings, describeBinding, parseBindingSpecs, removeAgentBindings } from "./agents.bindings.js";
import { requireValidConfig } from "./agents.command-shared.js";
import { buildAgentSummaries, withRegisteredAgents } from "./agents.config.js";

type AgentsBindingsListOptions = {
  agent?: string;
  json?: boolean;
};

type AgentsBindOptions = {
  agent?: string;
  bind?: string[];
  json?: boolean;
};

type AgentsUnbindOptions = {
  agent?: string;
  bind?: string[];
  all?: boolean;
  json?: boolean;
};

function resolveAgentId(
  cfg: Awaited<ReturnType<typeof requireValidConfig>>,
  agentInput: string | undefined,
  params?: { fallbackToDefault?: boolean },
): string | null {
  if (!cfg) {
    return null;
  }
  if (agentInput?.trim()) {
    return normalizeAgentId(agentInput);
  }
  if (params?.fallbackToDefault) {
    return resolveDefaultAgentId(withRegisteredAgents(cfg));
  }
  return null;
}

function hasAgent(cfg: Awaited<ReturnType<typeof requireValidConfig>>, agentId: string): boolean {
  if (!cfg) {
    return false;
  }
  return buildAgentSummaries(cfg).some((summary) => summary.id === agentId);
}

function formatBindingOwnerLine(binding: AgentRouteBinding): string {
  return `${normalizeAgentId(binding.agentId)} <- ${describeBinding(binding)}`;
}

function resolveTargetAgentIdOrExit(params: {
  cfg: Awaited<ReturnType<typeof requireValidConfig>>;
  runtime: RuntimeEnv;
  agentInput: string | undefined;
}): string | null {
  const agentId = resolveAgentId(params.cfg, params.agentInput?.trim(), {
    fallbackToDefault: true,
  });
  if (!agentId) {
    params.runtime.error("Unable to resolve agent id.");
    params.runtime.exit(1);
    return null;
  }
  if (!hasAgent(params.cfg, agentId)) {
    params.runtime.error(`Agent "${agentId}" not found.`);
    params.runtime.exit(1);
    return null;
  }
  return agentId;
}

function formatBindingConflicts(conflicts: Array<{ binding: AgentRouteBinding; existingAgentId: string }>): string[] {
  return conflicts.map((conflict) => `${describeBinding(conflict.binding)} (agent=${conflict.existingAgentId})`);
}

function resolveParsedBindingsOrExit(params: {
  runtime: RuntimeEnv;
  cfg: NonNullable<Awaited<ReturnType<typeof requireValidConfig>>>;
  agentId: string;
  bindValues: string[] | undefined;
  emptyMessage: string;
}): ReturnType<typeof parseBindingSpecs> | null {
  const specs = (params.bindValues ?? []).map((value) => value.trim()).filter(Boolean);
  if (specs.length === 0) {
    params.runtime.error(params.emptyMessage);
    params.runtime.exit(1);
    return null;
  }

  const parsed = parseBindingSpecs({ agentId: params.agentId, specs, config: params.cfg });
  if (parsed.errors.length > 0) {
    params.runtime.error(parsed.errors.join("\n"));
    params.runtime.exit(1);
    return null;
  }
  return parsed;
}

function emitJsonPayload(params: {
  runtime: RuntimeEnv;
  json: boolean | undefined;
  payload: unknown;
  conflictCount?: number;
}): boolean {
  if (!params.json) {
    return false;
  }
  writeRuntimeJson(params.runtime, params.payload);
  if ((params.conflictCount ?? 0) > 0) {
    params.runtime.exit(1);
  }
  return true;
}

async function mutateBindingConfigOrReportConflict(params: {
  label: string;
  mutator: (config: Record<string, unknown>) => true | typeof SKIP_WRITE;
  runtime: RuntimeEnv;
  json?: boolean;
}): Promise<"written" | "skipped" | "conflict"> {
  try {
    const outcome = await mutateConfigFile((config) => params.mutator(config), {
      label: params.label,
    });
    return outcome === SKIP_WRITE ? "skipped" : "written";
  } catch (error) {
    if (!isConfigWriteConflictError(error)) {
      throw error;
    }
    const errorMessage = "Config changed while updating routing bindings.";
    const retryHint = "Reload the config and retry.";
    if (params.json) {
      writeRuntimeJson(params.runtime, {
        ok: false,
        error: errorMessage,
        hints: [retryHint],
      });
    } else {
      params.runtime.error(errorMessage);
      params.runtime.error(retryHint);
    }
    params.runtime.exit(1);
    return "conflict";
  }
}

async function resolveConfigAndTargetAgentIdOrExit(params: {
  runtime: RuntimeEnv;
  agentInput: string | undefined;
}): Promise<{
  cfg: NonNullable<Awaited<ReturnType<typeof requireValidConfig>>>;
  agentId: string;
} | null> {
  const cfg = await requireValidConfig(params.runtime);
  if (!cfg) {
    return null;
  }
  const agentId = resolveTargetAgentIdOrExit({
    cfg,
    runtime: params.runtime,
    agentInput: params.agentInput,
  });
  if (!agentId) {
    return null;
  }
  return { cfg, agentId };
}

export async function agentsBindingsCommand(opts: AgentsBindingsListOptions, runtime: RuntimeEnv = defaultRuntime) {
  const cfg = await requireValidConfig(runtime);
  if (!cfg) {
    return;
  }

  const filterAgentId = resolveAgentId(cfg, opts.agent?.trim());
  if (opts.agent && !filterAgentId) {
    runtime.error("Agent id is required.");
    runtime.exit(1);
    return;
  }
  if (filterAgentId && !hasAgent(cfg, filterAgentId)) {
    runtime.error(`Agent "${filterAgentId}" not found.`);
    runtime.exit(1);
    return;
  }

  const filtered = listRouteBindings(cfg).filter(
    (binding) => !filterAgentId || normalizeAgentId(binding.agentId) === filterAgentId,
  );
  if (opts.json) {
    writeRuntimeJson(
      runtime,
      filtered.map((binding) => ({
        agentId: normalizeAgentId(binding.agentId),
        match: binding.match,
        description: describeBinding(binding),
      })),
    );
    return;
  }

  if (filtered.length === 0) {
    runtime.log(filterAgentId ? `No routing bindings for agent "${filterAgentId}".` : "No routing bindings.");
    return;
  }

  runtime.log(["Routing bindings:", ...filtered.map((binding) => `- ${formatBindingOwnerLine(binding)}`)].join("\n"));
}

export async function agentsBindCommand(opts: AgentsBindOptions, runtime: RuntimeEnv = defaultRuntime) {
  const resolved = await resolveConfigAndTargetAgentIdOrExit({
    runtime,
    agentInput: opts.agent,
  });
  if (!resolved) {
    return;
  }
  const { cfg, agentId } = resolved;
  if (agentId === ENGRAM_AGENT_ID) {
    runtime.error(`"${ENGRAM_AGENT_ID}" is a reserved system agent and cannot receive channel bindings.`);
    runtime.exit(1);
    return;
  }

  const parsed = resolveParsedBindingsOrExit({
    runtime,
    cfg,
    agentId,
    bindValues: opts.bind,
    emptyMessage: "Provide at least one --bind <channel[:accountId]>.",
  });
  if (!parsed) {
    return;
  }

  let result: ReturnType<typeof applyAgentBindings> | null = null;
  const writeOutcome = await mutateBindingConfigOrReportConflict({
    label: "cli/agents.bind",
    mutator: (config) => {
      const next = applyAgentBindings(config as PlayerOneConfig, parsed.bindings);
      result = next;
      if (next.added.length === 0 && next.updated.length === 0) {
        return SKIP_WRITE;
      }
      config.bindings = next.config.bindings;
      return true;
    },
    runtime,
    json: opts.json,
  });
  if (writeOutcome === "conflict" || !result) {
    return;
  }
  const finalResult = result as ReturnType<typeof applyAgentBindings>;
  if (writeOutcome === "written" && !opts.json) {
    logConfigUpdated(runtime);
  }

  const payload = {
    agentId,
    added: finalResult.added.map(describeBinding),
    updated: finalResult.updated.map(describeBinding),
    skipped: finalResult.skipped.map(describeBinding),
    conflicts: formatBindingConflicts(finalResult.conflicts),
  };
  if (emitJsonPayload({ runtime, json: opts.json, payload, conflictCount: finalResult.conflicts.length })) {
    return;
  }

  if (finalResult.added.length > 0) {
    runtime.log("Added bindings:");
    for (const binding of finalResult.added) {
      runtime.log(`- ${describeBinding(binding)}`);
    }
  } else if (finalResult.updated.length === 0) {
    runtime.log("No new bindings added.");
  }

  if (finalResult.updated.length > 0) {
    runtime.log("Updated bindings:");
    for (const binding of finalResult.updated) {
      runtime.log(`- ${describeBinding(binding)}`);
    }
  }

  if (finalResult.skipped.length > 0) {
    runtime.log("Already present:");
    for (const binding of finalResult.skipped) {
      runtime.log(`- ${describeBinding(binding)}`);
    }
  }

  if (finalResult.conflicts.length > 0) {
    runtime.error("Skipped bindings already claimed by another agent:");
    for (const conflict of finalResult.conflicts) {
      runtime.error(`- ${describeBinding(conflict.binding)} (agent=${conflict.existingAgentId})`);
    }
    runtime.exit(1);
  }
}

export async function agentsUnbindCommand(opts: AgentsUnbindOptions, runtime: RuntimeEnv = defaultRuntime) {
  const resolved = await resolveConfigAndTargetAgentIdOrExit({
    runtime,
    agentInput: opts.agent,
  });
  if (!resolved) {
    return;
  }
  const { cfg, agentId } = resolved;
  if (opts.all && (opts.bind?.length ?? 0) > 0) {
    runtime.error("Use either --all or --bind, not both.");
    runtime.exit(1);
    return;
  }

  if (opts.all) {
    let removed: AgentRouteBinding[] = [];
    const writeOutcome = await mutateBindingConfigOrReportConflict({
      label: "cli/agents.unbind",
      mutator: (config) => {
        const freshCfg = config as PlayerOneConfig;
        const existing = listRouteBindings(freshCfg);
        removed = existing.filter((binding) => normalizeAgentId(binding.agentId) === agentId);
        const keptRoutes = existing.filter((binding) => normalizeAgentId(binding.agentId) !== agentId);
        const nonRoutes = (freshCfg.bindings ?? []).filter((binding) => !isRouteBinding(binding));
        if (removed.length === 0) {
          return SKIP_WRITE;
        }
        const remaining = [...keptRoutes, ...nonRoutes];
        if (remaining.length > 0) {
          config.bindings = remaining;
        } else {
          delete config.bindings;
        }
        return true;
      },
      runtime,
      json: opts.json,
    });
    if (writeOutcome === "conflict") {
      return;
    }
    if (writeOutcome === "skipped" || removed.length === 0) {
      runtime.log(`No bindings to remove for agent "${agentId}".`);
      return;
    }
    if (!opts.json) {
      logConfigUpdated(runtime);
    }
    const payload = {
      agentId,
      removed: removed.map(describeBinding),
      missing: [] as string[],
      conflicts: [] as string[],
    };
    if (emitJsonPayload({ runtime, json: opts.json, payload })) {
      return;
    }
    runtime.log(`Removed ${removed.length} binding(s) for "${agentId}".`);
    return;
  }

  const parsed = resolveParsedBindingsOrExit({
    runtime,
    cfg,
    agentId,
    bindValues: opts.bind,
    emptyMessage: "Provide at least one --bind <channel[:accountId]> or use --all.",
  });
  if (!parsed) {
    return;
  }

  let result: ReturnType<typeof removeAgentBindings> | null = null;
  const writeOutcome = await mutateBindingConfigOrReportConflict({
    label: "cli/agents.unbind",
    mutator: (config) => {
      const next = removeAgentBindings(config as PlayerOneConfig, parsed.bindings);
      result = next;
      if (next.removed.length === 0) {
        return SKIP_WRITE;
      }
      if (next.config.bindings !== undefined) {
        config.bindings = next.config.bindings;
      } else {
        delete config.bindings;
      }
      return true;
    },
    runtime,
    json: opts.json,
  });
  if (writeOutcome === "conflict" || !result) {
    return;
  }
  const finalResult = result as ReturnType<typeof removeAgentBindings>;
  if (writeOutcome === "written" && !opts.json) {
    logConfigUpdated(runtime);
  }

  const payload = {
    agentId,
    removed: finalResult.removed.map(describeBinding),
    missing: finalResult.missing.map(describeBinding),
    conflicts: formatBindingConflicts(finalResult.conflicts),
  };
  if (emitJsonPayload({ runtime, json: opts.json, payload, conflictCount: finalResult.conflicts.length })) {
    return;
  }

  if (finalResult.removed.length > 0) {
    runtime.log("Removed bindings:");
    for (const binding of finalResult.removed) {
      runtime.log(`- ${describeBinding(binding)}`);
    }
  } else {
    runtime.log("No bindings removed.");
  }
  if (finalResult.missing.length > 0) {
    runtime.log("Not found:");
    for (const binding of finalResult.missing) {
      runtime.log(`- ${describeBinding(binding)}`);
    }
  }
  if (finalResult.conflicts.length > 0) {
    runtime.error("Bindings are owned by another agent:");
    for (const conflict of finalResult.conflicts) {
      runtime.error(`- ${describeBinding(conflict.binding)} (agent=${conflict.existingAgentId})`);
    }
    runtime.exit(1);
  }
}
