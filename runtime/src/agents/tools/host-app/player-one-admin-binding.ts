/**
 * Stable public URLs for permanently hosted apps, managed directly through
 * Player One Admin. The persisted domain is independent of the volatile local port,
 * so an operator's link can survive a runtime or pod restart.
 *
 * A first allocation asks Player One Admin to mint a domain. On later boots, the
 * existing domain is pointed at the current port instead of minting a new URL.
 * If Player One Admin rejects reusing an allocated subdomain, a fresh allocated URL
 * is used as a fallback. Custom domains never fall back to a different name.
 *
 * Re-pointing needs a delete and a create, because a binding's port cannot be
 * updated in place. That makes the destructive half unavoidable, so the rules
 * are: never leave the domain unbound without trying to put back what was
 * there, never discard the domain itself (it is the operator's link and the
 * next boot should reclaim it), and never report success for a binding that is
 * not actually routing (#487).
 */

import type { BindingResponse, PlayerOneAdminClient } from "../../../platform/player-one-admin/client.js";
import type { AppUrlBinding } from "./types.js";

async function findBindingId(client: PlayerOneAdminClient, domain: string): Promise<string | undefined> {
  const bindings = await client.getBindings();
  return bindings.find((binding) => binding.domain === domain)?.id;
}

/** Ensure that a managed app has a stable public URL for its current port. */
export async function ensureStableBinding(
  existing: AppUrlBinding | undefined,
  port: number,
  client: PlayerOneAdminClient,
): Promise<AppUrlBinding> {
  if (!existing) {
    const site = await client.createSite(port);
    if (!site?.domain) {
      throw new Error("Player One Admin create-site returned no domain");
    }
    const bindingId = await findBindingId(client, site.domain).catch(() => undefined);
    return { port, domain: site.domain, bindingId, kind: "allocated" };
  }

  const bindings = await client.getBindings();
  const match = bindings.find((binding) => binding.domain === existing.domain);
  if (match && match.port === port && match.isActive) {
    return { ...existing, bindingId: match.id, notRouting: undefined };
  }
  if (match) {
    await client.deleteBinding(match.id).catch(() => undefined);
  }

  try {
    const created: BindingResponse = await client.createBinding(port, existing.domain);
    if (!created?.domain) {
      throw new Error("Player One Admin create-binding returned no domain");
    }
    return {
      port,
      domain: created.domain,
      bindingId: created.id,
      kind: existing.kind,
      // A binding that exists but is inactive routes nothing. The reuse check
      // above already demands isActive; demanding it here too closes the gap
      // where a created-inactive binding was recorded as a success.
      ...(await settleActive(client, created)),
    };
  } catch (error) {
    if (existing.kind === "custom") {
      // A custom domain never becomes a different name, so there is nothing to
      // fall back to -- but the delete already happened. Put it back if we can,
      // and tell the caller the URL is not routing either way.
      return await restoreOrMarkUnrouted(client, existing, match, error);
    }
    const site = await client.createSite(port).catch(() => null);
    if (!site?.domain) {
      // Both the re-bind and the fresh allocation failed. The old binding is
      // already gone; restoring it is the only way the operator's link works
      // again without waiting for the next boot. Keep the domain regardless --
      // discarding it turns a recoverable failure into a permanently changed URL.
      return await restoreOrMarkUnrouted(client, existing, match, error);
    }
    const bindingId = await findBindingId(client, site.domain).catch(() => undefined);
    return { port, domain: site.domain, bindingId, kind: "allocated" };
  }
}

/** A created binding that is not active routes nothing; activate it if we can,
 * and record the failure rather than reporting a working URL. */
async function settleActive(
  client: PlayerOneAdminClient,
  created: BindingResponse,
): Promise<Pick<AppUrlBinding, "notRouting">> {
  if (created.isActive) {
    return { notRouting: undefined };
  }
  try {
    const updated = await client.updateBinding(created.id, true);
    if (updated?.isActive) {
      return { notRouting: undefined };
    }
  } catch {
    // fall through to the honest answer
  }
  return {
    notRouting: { since: Date.now(), reason: "Player One Admin binding is not active" },
  };
}

/** Try to put back the binding the re-point destroyed. Either way the domain is
 * kept, and the result says plainly whether anything routes it. */
async function restoreOrMarkUnrouted(
  client: PlayerOneAdminClient,
  existing: AppUrlBinding,
  removed: BindingResponse | undefined,
  error: unknown,
): Promise<AppUrlBinding> {
  const reason = error instanceof Error ? error.message : String(error);
  if (removed) {
    try {
      const restored = await client.createBinding(removed.port, existing.domain);
      if (restored?.domain) {
        return {
          ...existing,
          port: removed.port,
          bindingId: restored.id,
          ...(await settleActive(client, restored)),
        };
      }
    } catch {
      // The restore failed too; say so below rather than claiming a URL.
    }
  }
  return { ...existing, notRouting: { since: Date.now(), reason } };
}

/**
 * Release a managed app's public allocation on permanent teardown.
 *
 * The plan quota counts SITES (Player One Admin `SiteLimits.MaxSites`), and a site's
 * lifecycle is create/stop -- there is no delete-site. The system binding that
 * `createSite` mints alongside it is deliberately NOT deletable: Player One Admin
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
  client: PlayerOneAdminClient,
): Promise<{ errors: string[] }> {
  if (!binding) {
    return { errors: [] };
  }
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
