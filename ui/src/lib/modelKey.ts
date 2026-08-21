/**
 * How a model's routing key is spelled, UI side.
 *
 * This mirrors `modelKey` in `easyclaw/src/agents/model-key.ts`, which is the
 * gateway's canonical derivation. The UI cannot import from the gateway
 * package, so the rule is duplicated here rather than shared -- and that
 * duplication is the thing to be careful about, because #491 was caused by
 * exactly this key having two spellings.
 *
 * Keep the two in step. If the gateway's derivation changes, this changes with
 * it: any divergence means an operator's ignore is written under a key the
 * router will never read, and nothing errors when that happens.
 */

/**
 * Spell the routing key for a provider/model pair, idempotently.
 *
 * A model id that already carries its provider prefix is returned unchanged, so
 * the key never doubles up. Without this, a model whose id begins with its own
 * provider (`p` + `p/x`) produced `p/p/x` here while the router read `p/x`.
 */
export function modelKey(provider: string, model: string): string {
  const providerId = provider.trim();
  const modelId = model.trim();
  if (!providerId) {
    return modelId;
  }
  if (!modelId) {
    return providerId;
  }
  return modelId.toLowerCase().startsWith(`${providerId.toLowerCase()}/`)
    ? modelId
    : `${providerId}/${modelId}`;
}
