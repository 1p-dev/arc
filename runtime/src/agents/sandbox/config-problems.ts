/**
 * Every sandbox in a config, judged against the write policy, plus the diff
 * that says which problems a WRITE would introduce.
 *
 * The diff is the load-bearing part and the reason this is not simply "refuse
 * an invalid config". Config writes validate the WHOLE merged candidate, not
 * the patch, so a flat refusal would mean that a tenant already holding a bad
 * sandbox -- exactly the tenant #715 is about, with 117 agents -- could never
 * write ANY config change again until it was fixed by hand. That wedges the
 * admin surface of the instance least able to recover. So a write is refused
 * only for a problem it INTRODUCES or CHANGES; state already on disk is
 * reported through the boot warning instead, where a person reads it without
 * the runtime refusing to move.
 *
 * "Config is the runtime's lifeline" (AGENTS.md): the same reasoning is why
 * these are warnings and never errors on the LOAD path. A refusal at load time
 * would crash-loop the tenant on the state it is trying to warn about.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { resolveDefaultAgentId } from "../agent-scope.js";
import {
  describeDefaultAgentSandboxRefusal,
  describeUnusableSandboxBackend,
  type SandboxBackendSettingsInput,
} from "./backend-policy.js";
import { resolveSandboxConfigForAgent } from "./config.js";

export type SandboxConfigProblem = {
  /** The agent whose resolved sandbox is unusable. */
  agentId: string;
  /** Dotted config path of the sandbox block to change. */
  path: string;
  message: string;
};

type AgentEntryLike = { id?: string; sandbox?: SandboxBackendSettingsInput };

function agentEntries(config: PlayerOneConfig | undefined): AgentEntryLike[] {
  const list = config?.agents?.list;
  return Array.isArray(list) ? (list as AgentEntryLike[]) : [];
}

/**
 * Every agent id this config actually resolves a sandbox for: the default
 * agent plus every listed entry. Defaults-driven sandboxes need no separate
 * pass -- `agents.defaults.sandbox` resolves INTO each of these agents, so a
 * problem in the defaults is reported once per agent it actually reaches,
 * which is also the only way to say whose turns would break.
 */
function knownAgentIds(config: PlayerOneConfig | undefined): string[] {
  const ids = new Set<string>();
  const defaultId = resolveDefaultAgentId(config as PlayerOneConfig);
  if (defaultId) {
    ids.add(defaultId);
  }
  for (const entry of agentEntries(config)) {
    const id = typeof entry?.id === "string" ? entry.id.trim() : "";
    if (id) {
      ids.add(id);
    }
  }
  return [...ids];
}

/** The dotted path of the sandbox block that governs this agent. */
export function sandboxConfigPathForAgent(config: PlayerOneConfig | undefined, agentId: string): string {
  const index = agentEntries(config).findIndex((entry) => entry?.id === agentId);
  return index >= 0 && agentEntries(config)[index]?.sandbox
    ? `agents.list.${index}.sandbox`
    : "agents.defaults.sandbox";
}

/**
 * The sandbox settings as the agent will actually see them, in the shape the
 * pure rule reads. `resolveSandboxConfigForAgent` owns the agent-over-global
 * merge, so this does not restate it; only "did anyone write a backend down"
 * is read from the raw entries, because the resolver has by then substituted
 * the default and cannot answer it.
 */
function resolvedSandboxFor(config: PlayerOneConfig, agentId: string): SandboxBackendSettingsInput {
  const resolved = resolveSandboxConfigForAgent(config, agentId);
  const entry = agentEntries(config).find((candidate) => candidate?.id === agentId);
  const explicitBackend =
    (typeof entry?.sandbox?.backend === "string" ? entry.sandbox.backend.trim() : "") ||
    (typeof config?.agents?.defaults?.sandbox?.backend === "string"
      ? config.agents.defaults.sandbox.backend.trim()
      : "");
  return {
    mode: resolved.mode,
    ...(explicitBackend ? { backend: explicitBackend } : {}),
    ssh: { target: resolved.ssh?.target },
  };
}

/** Every unusable sandbox this config would run, one problem per agent. */
export function listSandboxConfigProblems(config: PlayerOneConfig | undefined): SandboxConfigProblem[] {
  if (!config) {
    return [];
  }
  const problems: SandboxConfigProblem[] = [];
  const defaultAgentId = resolveDefaultAgentId(config);
  for (const agentId of knownAgentIds(config)) {
    let sandbox: SandboxBackendSettingsInput;
    try {
      sandbox = resolvedSandboxFor(config, agentId);
    } catch {
      // A config too malformed to resolve a sandbox from is the schema's
      // problem to report, not this rule's; never turn it into a sandbox
      // refusal that would mask the real issue.
      continue;
    }
    const path = sandboxConfigPathForAgent(config, agentId);
    // The default agent is judged first and alone: "this agent must not be
    // sandboxed at all" (#717) answers the question that "and its backend
    // cannot run" only elaborates, and reporting both would bury the one that
    // matters under the one that does not.
    const message =
      agentId === defaultAgentId
        ? describeDefaultAgentSandboxRefusal({ sandbox, agentId, configPath: path })
        : describeUnusableSandboxBackend({ sandbox, configPath: path });
    if (message) {
      problems.push({ agentId, path, message });
    }
  }
  return problems;
}

/**
 * The problems `next` has that `previous` did not have for the same agent --
 * that is, the ones this write is responsible for.
 *
 * Keyed by agent id and message together: changing an already-broken sandbox
 * into a DIFFERENTLY broken one is still this write's doing, and must be
 * refused, while leaving an untouched one exactly as it was must not be.
 */
export function findIntroducedSandboxProblems(params: {
  previous: PlayerOneConfig | undefined;
  next: PlayerOneConfig | undefined;
}): SandboxConfigProblem[] {
  const before = new Set(
    listSandboxConfigProblems(params.previous).map((problem) => `${problem.agentId}::${problem.message}`),
  );
  return listSandboxConfigProblems(params.next).filter(
    (problem) => !before.has(`${problem.agentId}::${problem.message}`),
  );
}

/** One sentence for a refusal or a warning that carries several problems. */
export function summarizeSandboxConfigProblems(problems: readonly SandboxConfigProblem[]): string {
  return problems.map((problem) => problem.message).join(" ");
}
