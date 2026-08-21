/**
 * How a model's routing key is spelled. One derivation, many consumers.
 *
 * This lives in its own leaf module, with no imports, on purpose. The obvious
 * home is `model-selection.ts`, but that pulls in the whole curated catalogue,
 * the config types and agent scope -- far too heavy for the routing store and
 * the gateway method that also need this spelling. A key derivation everyone
 * can afford to import is a derivation everyone will actually use, which is the
 * whole point: #491 happened because the writer could not cheaply reach the
 * readers' spelling and grew its own.
 */

/**
 * Spell the routing key for a provider/model pair, idempotently.
 *
 * A model id that already carries its provider prefix is returned unchanged, so
 * the key never doubles up. `fal` + `fal-ai/flux/dev` stays
 * `fal/fal-ai/flux/dev`, because `fal-ai/` is not `fal/` -- the curated
 * catalogue's one slashed id is deliberately unaffected.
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

/**
 * Spell the routing key for an already-joined `provider/model` reference.
 *
 * Splits on the FIRST slash, which is the established convention: everything
 * after it is the model id, slashes and all. Applying `modelKey` to the halves
 * makes the result idempotent, so a key that doubled its provider prefix
 * (`p/p/x`, the #491 shape) collapses back to the spelling every reader uses,
 * and a well-formed key is returned untouched.
 *
 * Returns the input unchanged when it carries no slash, or when either half is
 * empty: this normalises, it does not validate. Callers that require a
 * well-formed reference check that themselves and report their own error.
 */
export function canonicalModelKey(rawModelKey: string): string {
  const raw = rawModelKey.trim();
  const slash = raw.indexOf("/");
  if (slash <= 0) {
    return raw;
  }
  const provider = raw.slice(0, slash).trim();
  const model = raw.slice(slash + 1).trim();
  if (!provider || !model) {
    return raw;
  }
  return modelKey(provider, model);
}
