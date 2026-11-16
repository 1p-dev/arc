/**
 * The name a flow run acts under in Vault and on connections: `flow:<workspace>:<flow>`. An agent's
 * id is path-safe and never holds a colon, so no agent can carry one.
 */
export const FLOW_RUNTIME_PRINCIPAL_PREFIX = "flow:";

export function isFlowRuntimePrincipalId(value: string | undefined): boolean {
  return Boolean(value?.startsWith(FLOW_RUNTIME_PRINCIPAL_PREFIX));
}
