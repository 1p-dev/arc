/**
 * Which sandbox backend a config asks for, and whether it can actually run.
 *
 * The rule this module owns exists because of tenant 4d5e6f71 (#715). Its
 * default agent carried `sandbox: {mode: "all"}` and NO `backend`. The backend
 * defaulted to the bare string "docker"; a k8s tenant pod has no Docker; so
 * every agent turn threw ENOENT inside every model attempt, for ever, and the
 * failure surfaced as a provider outage that never happened. The config was
 * unusable from the moment it was written and nothing said so until it reached
 * the model chain.
 *
 * The operator's ruling is RESOLVE-AND-REFUSE: pick the backend the host can
 * actually run, record that choice explicitly so the config describes itself,
 * and refuse the write when nothing workable exists -- so the failure lands at
 * write time with a person reading it, rather than inside every model attempt
 * for ever.
 *
 * Two deliberate limits on "can actually run":
 *
 * 1. This module never probes the host. It runs inside config validation,
 *    which is pure, synchronous and executed on every config read; shelling
 *    out to look for Docker there would be neither. What it CAN know for
 *    certain is what the config itself fails to supply -- and the ssh backend
 *    requires an explicit `ssh.target` (`ssh-backend.ts`), which is a
 *    knowable, deterministic refusal. A backend that is merely missing from
 *    the host still fails at runtime, but since #715 it fails as
 *    `invalid_config`: one truthful error naming the real cause, with no
 *    provider blamed and no account paused.
 *
 * 2. Whether a backend id is REGISTERED is knowable only where the plugins
 *    that register backends have loaded, which config validation cannot
 *    assume (it runs at boot, before them). So the caller supplies that
 *    knowledge when it has it, through `isBackendRegistered`, and the rule
 *    stays one function with one set of sentences rather than two that drift.
 */

import { isActiveSandboxModeValue } from "../../canon/agent-local-resource-principal.js";

/** The sandbox settings shape this module reads, from config or from a patch. */
export type SandboxBackendSettingsInput = {
  mode?: string;
  backend?: string;
  ssh?: { target?: string };
};

/**
 * The backend chosen when the config names none.
 *
 * `ssh`, because it is the one backend that works on BOTH a tenant pod and
 * bare metal; `docker` -- the previous default -- cannot run on a k8s tenant
 * at all, which is the whole of #715. The default value is the smaller half of
 * this module: a sandbox that resolves to `ssh` without an `ssh.target` is
 * refused below, so an implicit sandbox does not silently become a working one
 * either. The refusal is the substance.
 */
export const DEFAULT_SANDBOX_BACKEND = "ssh";

function trimmed(value: string | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Is this sandbox switched on at all? */
export function isSandboxEnabled(sandbox: SandboxBackendSettingsInput | undefined): boolean {
  return isActiveSandboxModeValue(sandbox?.mode);
}

/**
 * The backend this sandbox will actually use: what it names, else the default.
 *
 * Callers that WRITE a sandbox record the answer explicitly, so the config
 * stops depending on a default that a later release could change under it.
 */
export function resolveSandboxBackendId(sandbox: SandboxBackendSettingsInput | undefined): string {
  return trimmed(sandbox?.backend) || DEFAULT_SANDBOX_BACKEND;
}

/**
 * Why this sandbox cannot run, in a sentence a person reading a refusal can
 * act on -- or `null` when it can.
 *
 * `configPath` is the dotted path of the sandbox block being judged, so the
 * message names the key the reader has to change rather than a generic one.
 */
export function describeUnusableSandboxBackend(params: {
  sandbox: SandboxBackendSettingsInput | undefined;
  configPath: string;
  /** Supplied only by callers running where backend registrations exist. */
  isBackendRegistered?: (backendId: string) => boolean;
}): string | null {
  const { sandbox, configPath } = params;
  if (!isSandboxEnabled(sandbox)) {
    return null;
  }
  const backend = resolveSandboxBackendId(sandbox);
  const named = trimmed(sandbox?.backend).length > 0;
  const origin = named
    ? `names sandbox backend "${backend}"`
    : `has no sandbox backend, so it resolves to "${backend}"`;

  if (params.isBackendRegistered && !params.isBackendRegistered(backend)) {
    return (
      `${configPath} ${origin}, which is not a backend this instance can run. ` +
      `Use "docker" or "ssh", or load the plugin that provides "${backend}".`
    );
  }

  if (backend === "ssh" && trimmed(sandbox?.ssh?.target).length === 0) {
    return (
      `${configPath} ${origin}, but the ssh backend requires an explicit ssh.target and none is set. ` +
      `Set ${configPath}.ssh.target to the host the sandbox runs on, name a different backend, ` +
      `or set ${configPath}.mode="off".`
    );
  }

  return null;
}

/**
 * Why the DEFAULT agent may not be sandboxed (#717), or `null` when the write
 * is fine.
 *
 * The sandbox design presumes the default agent is the un-jailed owner. Every
 * sandboxed agent has an owner (defaulting to `main`) and only that owner can
 * mutate its tools, skills, prompt and workspaces (`registry/create.ts`); the
 * operator tools that do the mutating -- `site_admin` and the rest of
 * TOOLS_PROVISIONING -- are owner-only and deliberately never sandbox-reachable.
 *
 * A jailed default agent therefore owns itself and can reach none of them, and
 * because it is the DEFAULT, no supervisor exists anywhere else either. The
 * live instance had 117 agents and not one of them could reach an operator
 * tool. That is not a degraded state the instance recovers from; it is an
 * instance with nobody left who can administer it.
 *
 * Shaped after `agent_delete`'s refusals, which already protect main, the
 * default agent and core-provisioned agents: name the agent, say why, and give
 * the alternative in the same sentence.
 */
export function describeDefaultAgentSandboxRefusal(params: {
  sandbox: SandboxBackendSettingsInput | undefined;
  agentId: string;
  configPath: string;
}): string | null {
  if (!isSandboxEnabled(params.sandbox)) {
    return null;
  }
  return (
    `'${params.agentId}' is the default agent and cannot be sandboxed. ` +
    "Only an un-jailed owner can administer a sandboxed agent, and the operator tools that do it " +
    "(site_admin and the rest) are never reachable from inside a jail -- so a jailed default agent owns " +
    "itself, can reach none of them, and leaves the instance with no agent able to administer it. " +
    `Create a separate agent for the jailed, public-facing role and leave the default agent un-jailed, ` +
    `or set ${params.configPath}.mode="off".`
  );
}

/**
 * Why a SANDBOXED agent may not be made the main agent: the rule above, said
 * to the one asking for the other half of it. Same reason, same way out.
 */
export function describeSandboxedAgentMainRefusal(agentId: string): string {
  return (
    `'${agentId}' is sandboxed, so it cannot be made the main agent. ` +
    "The main agent has to be an un-jailed owner: only it can administer the other agents, and a jailed " +
    "agent cannot reach the operator tools that do. " +
    "Keep it for the public-facing role and make another agent the main one, or turn its sandbox off first."
  );
}
