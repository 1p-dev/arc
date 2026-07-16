/**
 * Stable public URLs for permanently hosted apps, managed directly through
 * Easy Admin. The persisted domain is independent of the volatile local port,
 * so an operator's link can survive a gateway or pod restart.
 *
 * A first allocation asks Easy Admin to mint a domain. On later boots, the
 * existing domain is pointed at the current port instead of minting a new URL.
 * If Easy Admin rejects reusing an allocated subdomain, a fresh allocated URL
 * is used as a fallback. Custom domains never fall back to a different name.
 */

import type { BindingResponse, EasyAdminClient } from "../../easy-admin/client.js";
import type { AppUrlBinding } from "./types.js";

async function findBindingId(
  client: EasyAdminClient,
  domain: string,
): Promise<string | undefined> {
  const bindings = await client.getBindings();
  return bindings.find((binding) => binding.domain === domain)?.id;
}

/** Ensure that a managed app has a stable public URL for its current port. */
export async function ensureStableBinding(
  existing: AppUrlBinding | undefined,
  port: number,
  client: EasyAdminClient,
): Promise<AppUrlBinding> {
  if (!existing) {
    const site = await client.createSite(port);
    if (!site?.domain) throw new Error("Easy Admin create-site returned no domain");
    const bindingId = await findBindingId(client, site.domain).catch(() => undefined);
    return { port, domain: site.domain, bindingId, kind: "allocated" };
  }

  const bindings = await client.getBindings();
  const match = bindings.find((binding) => binding.domain === existing.domain);
  if (match && match.port === port && match.isActive) {
    return { ...existing, bindingId: match.id };
  }
  if (match) await client.deleteBinding(match.id).catch(() => undefined);

  try {
    const created: BindingResponse = await client.createBinding(port, existing.domain);
    if (!created?.domain) throw new Error("Easy Admin create-binding returned no domain");
    return {
      port,
      domain: created.domain,
      bindingId: created.id,
      kind: existing.kind,
    };
  } catch (error) {
    if (existing.kind === "custom") throw error;
    const site = await client.createSite(port);
    if (!site?.domain) throw error;
    const bindingId = await findBindingId(client, site.domain).catch(() => undefined);
    return { port, domain: site.domain, bindingId, kind: "allocated" };
  }
}

/** Remove a managed app's Easy Admin binding on permanent teardown. */
export async function removeBinding(
  binding: AppUrlBinding | undefined,
  client: EasyAdminClient,
): Promise<void> {
  if (!binding?.bindingId) return;
  await client.deleteBinding(binding.bindingId).catch(() => undefined);
}
