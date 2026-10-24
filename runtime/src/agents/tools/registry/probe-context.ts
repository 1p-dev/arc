/**
 * The context a tool factory is called with when the catalogue probes it for
 * its definition (name, description, parameters) rather than building it for a
 * run. One owner: the core recorders, the operator-package recorder and the
 * factories that must answer a probe differently (oc_vault_manage) all read it
 * from here.
 */

/** The reserved agent id a probe carries. No real agent can hold it. */
export const REGISTRY_PROBE_AGENT_ID = "__registry_probe__";

/** A fresh probe context per call, so a factory that mutates its context cannot taint the next probe. */
export function registryProbeContext(): { agentId: string; sessionKey: string; workspaceDir: string } {
  return { agentId: REGISTRY_PROBE_AGENT_ID, sessionKey: "", workspaceDir: "" };
}
