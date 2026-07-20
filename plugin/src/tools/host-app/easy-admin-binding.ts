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

/**
 * Release a managed app's public allocation on permanent teardown.
 *
 * The plan quota counts SITES (Easy Admin `SiteLimits.MaxSites`), and a site's
 * lifecycle is create/stop -- there is no delete-site. The system binding that
 * `createSite` mints alongside it is deliberately NOT deletable: Easy Admin
 * answers `DELETE /bindings/{id}` with 400 "Cannot delete system binding. Stop
 * the site instead."
 *
 * So stopping the site is the release, and it is keyed on the PORT -- no
 * bindingId needed. The previous implementation only called deleteBinding, and
 * bailed out entirely when `bindingId` was missing (which `ensureStableBinding`
 * can legitimately persist), so teardown never freed anything: every hosted app
 * leaked a site until the tenant hit "Sites limit exceeded for your plan"
 * (#188 -- observed live with two fully orphaned allocations).
 *
 * Failures are reported, not swallowed: a silent catch is what let this leak
 * run invisibly. Returns the problems so the caller can surface them.
 */
export async function releasePublicAllocation(
  binding: AppUrlBinding | undefined,
  client: EasyAdminClient,
): Promise<{ errors: string[] }> {
  if (!binding) return { errors: [] };
  const errors: string[] = [];

  // Custom (operator-owned) domains are ordinary bindings and DO delete. Do
  // this first so a failure here still lets the site stop below.
  if (binding.kind === "custom" && binding.bindingId) {
    try {
      await client.deleteBinding(binding.bindingId);
    } catch (error) {
      errors.push(`delete binding ${binding.domain}: ${(error as Error).message}`);
    }
  }

  // The actual quota release. Keyed on port, so it works even when the local
  // record never captured a bindingId.
  try {
    await client.stopSite(binding.port);
  } catch (error) {
    errors.push(`stop site on port ${binding.port}: ${(error as Error).message}`);
  }

  return { errors };
}
