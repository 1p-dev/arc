import type { GatewayClient } from "@/gateway/client";

type GatewayResponse = { ok: boolean; payload?: unknown; error?: { message?: string } };

/** Why the runtime refused, wherever it put the words: on the error, or in a payload that carries the reason. */
function refusalText(response: GatewayResponse, fallback: string): string {
  const payload = (response.payload ?? {}) as { error?: unknown; message?: unknown };
  for (const candidate of [response.error?.message, payload.message, payload.error]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate;
  }
  return fallback;
}

/**
 * Apply `patch` (a JSON merge patch: `null` deletes) to the runtime config,
 * against the config's current hash so a concurrent edit is refused rather
 * than overwritten. Throws with the runtime's message when it refuses.
 */
export async function patchConfig(
  gateway: Pick<GatewayClient, "request">,
  patch: Record<string, unknown>,
): Promise<void> {
  const current = (await gateway.request("config.get", {})) as GatewayResponse;
  if (!current.ok) throw new Error(refusalText(current, "Couldn't read the config"));
  const hash = (current.payload as { hash?: string } | undefined)?.hash;
  const params: Record<string, unknown> = {
    raw: JSON.stringify(patch),
    // [g1-patch] config.patch requires acknowledged_skills_loaded: the operator
    // is making this change on the page, so the UI acknowledges for them.
    acknowledged_skills_loaded: true,
    ...(hash ? { baseHash: hash } : {}),
  };
  const result = (await gateway.request("config.patch", params)) as GatewayResponse;
  if (!result.ok) throw new Error(refusalText(result, "The change was not saved"));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Two JSON merge patches as the one write they amount to: objects merge key by key, and `later`
 * wins wherever both set a value. A change that restarts the gateway, such as switching a channel
 * on, goes in the same write as what follows it, since a second write would race the restart.
 */
export function mergeConfigPatches(
  first: Record<string, unknown>,
  later: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...first };
  for (const [key, value] of Object.entries(later)) {
    const held = merged[key];
    merged[key] = isPlainObject(held) && isPlainObject(value) ? mergeConfigPatches(held, value) : value;
  }
  return merged;
}
