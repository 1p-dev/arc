/**
 * The Vault principal a signed flow webhook authorizes as. One owner, because of
 * the Slack lesson (engram `vault-ref-resolution-gaps`): a grant to a principal
 * that differs at all from the one the consumer asks as is a grant to nobody.
 * The webhook ingress resolves its signing secret with this format, and an
 * `oc_vault` request for that grant is built and checked with it, so the two
 * cannot drift. Pure: what the principal names is looked up elsewhere
 * (`flowdown/ingress/flow-webhook-facts.ts`).
 *
 * Each part is escaped so the format is unambiguous: a flow name is free text
 * from its `# Flow:` heading and a trigger name is whatever the declaration
 * says (the ingress URL-decodes the path it matches), so either may hold a
 * colon. Unescaped, flow `a` with trigger `b:c` and flow `a:b` with trigger `c`
 * were one principal, and a grant to one was a grant to the other. Only `%` and
 * `:` are escaped, so a name with neither keeps the spelling it always had and
 * a grant written for it still matches.
 */

export const FLOW_WEBHOOK_PRINCIPAL_PREFIX = "flow-webhook:";

export type FlowWebhookPrincipal = {
  workspaceId: string;
  flowName: string;
  trigger: string;
};

function escapePart(part: string): string {
  return part.replaceAll("%", "%25").replaceAll(":", "%3A");
}

/** The inverse of `escapePart`, or null for a `%` that `escapePart` never writes. */
function unescapePart(part: string): string | null {
  if (/%(?!25|3A)/u.test(part)) {
    return null;
  }
  return part.replaceAll("%3A", ":").replaceAll("%25", "%");
}

function isPrincipalPart(part: string): boolean {
  return part.length > 0 && part.trim() === part;
}

/**
 * `flow-webhook:<workspaceId>:<flowName>:<trigger>`, each part escaped, or null
 * when a part is empty or padded with whitespace: such a trigger cannot be
 * addressed at `/webhooks/<name>`, so it has no principal to verify as.
 */
export function flowWebhookPrincipalId(principal: {
  workspaceId: string;
  flowName: string;
  trigger: string | null | undefined;
}): string | null {
  const { workspaceId, flowName, trigger } = principal;
  if (typeof trigger !== "string" || ![workspaceId, flowName, trigger].every(isPrincipalPart)) {
    return null;
  }
  return `${FLOW_WEBHOOK_PRINCIPAL_PREFIX}${[workspaceId, flowName, trigger].map(escapePart).join(":")}`;
}

/**
 * A principal id back into its parts, or null. Only the exact spelling
 * `flowWebhookPrincipalId` writes is accepted, so no two ids parse to the same
 * webhook.
 */
export function parseFlowWebhookPrincipalId(value: string | undefined): FlowWebhookPrincipal | null {
  if (!value?.startsWith(FLOW_WEBHOOK_PRINCIPAL_PREFIX)) {
    return null;
  }
  const parts = value.slice(FLOW_WEBHOOK_PRINCIPAL_PREFIX.length).split(":");
  if (parts.length !== 3) {
    return null;
  }
  const [workspaceId, flowName, trigger] = parts.map(unescapePart);
  if (workspaceId === null || flowName === null || trigger === null) {
    return null;
  }
  const principal = { workspaceId, flowName, trigger };
  return flowWebhookPrincipalId(principal) === value ? principal : null;
}
