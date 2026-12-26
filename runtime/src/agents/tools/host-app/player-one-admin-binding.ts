/**
 * Stable public URLs for permanently hosted apps, through the platform's sidecar API.
 *
 * A site is a binding (the platform repo ADR-056): a domain to a port of this instance.
 * The first allocation asks the platform to mint an address. After that the agent
 * finds its binding by id, because a person may rename the address in the
 * dashboard, and records the address it has now. A new port moves the site
 * (`POST /sites/{port}/move`: ids, a person's own domains and the history kept);
 * nothing is ever deleted and made again.
 *
 * What a person did to a site stands (Frank, 2026-11-26): a site they turned off
 * stays off at restart, and one they removed is not made again. The result says
 * so in `personChange`, and a failure the agent hit says so in `notRouting`, so
 * no surface reports a URL that routes nothing (#487). When the platform could
 * not be read at all the record says `unchecked`: the site is as it was.
 */

import {
  createPlayerOneAdminClientFromEnv,
  type BindingResponse,
  type PlayerOneAdminClient,
} from "../../../platform/player-one-admin/client.js";
import type { AppUrlBinding } from "./types.js";

/** How long `hosting list` waits for the platform before it answers from the record alone. */
const LIVE_BINDINGS_WAIT_MS = 3000;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function findBindingId(client: PlayerOneAdminClient, domain: string): Promise<string | undefined> {
  const bindings = await client.getBindings();
  return bindings.find((binding) => binding.domain === domain)?.id;
}

/**
 * The agent's own binding: by its id; for a record from before ids were kept,
 * by its name. When neither is there, an address on the app's port (one a
 * person added) is the app's address now.
 */
export function findOwnBinding(bindings: BindingResponse[], existing: AppUrlBinding): BindingResponse | undefined {
  if (existing.bindingId) {
    const byId = bindings.find((binding) => binding.id === existing.bindingId);
    if (byId) {
      return byId;
    }
  } else {
    const byName = bindings.find((binding) => binding.domain === existing.domain);
    if (byName) {
      return byName;
    }
  }
  return bindings.find((binding) => binding.port === existing.port);
}

/** Whether the binding's newest state change turned it off, by a person or an admin. */
export function turnedOffBySomeoneElse(binding: BindingResponse): boolean {
  if (binding.isActive) {
    return false;
  }
  const newest = (binding.changes ?? []).toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
  return newest !== undefined && !newest.isActive && newest.by.kind !== "installation";
}

/** Ensure that a managed app keeps its public URL on its current port. */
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

  const own = findOwnBinding(await client.getBindings(), existing);
  if (!own) {
    // Removed outside the agent. The record keeps the last name, so the agent
    // can say which address went; nothing is made in its place.
    const since = existing.personChange?.kind === "removed" ? existing.personChange.since : Date.now();
    return {
      port: existing.port,
      domain: existing.domain,
      kind: existing.kind,
      personChange: { kind: "removed", since },
    };
  }

  const found: AppUrlBinding = { port: own.port, domain: own.domain, bindingId: own.id, kind: existing.kind };
  if (turnedOffBySomeoneElse(own)) {
    const since = existing.personChange?.kind === "off" ? existing.personChange.since : Date.now();
    return { ...found, personChange: { kind: "off", since } };
  }

  let current = own;
  if (own.port !== port) {
    try {
      const moved = await client.moveSite(own.port, port);
      current = moved.bindings.find((binding) => binding.id === own.id) ?? { ...own, port };
    } catch (error) {
      return {
        ...found,
        notRouting: { since: Date.now(), reason: `the site could not move to port ${port}: ${message(error)}` },
      };
    }
  }

  const placed: AppUrlBinding = { ...found, port: current.port, domain: current.domain };
  return current.isActive ? placed : { ...placed, ...(await settleActive(client, current.id)) };
}

/**
 * The record of a binding the platform could not be asked about: what was known
 * stands, marked as not checked. `ensureStableBinding` throws for an existing
 * binding only when that read fails, before it changes anything.
 */
export function uncheckedBinding(existing: AppUrlBinding, error: unknown): AppUrlBinding {
  return { ...existing, unchecked: { since: Date.now(), reason: message(error) } };
}

/**
 * A binding that is off routes nothing. One the agent's own side left off (not
 * a person) is turned on; if that fails, the record says so rather than
 * reporting a working URL.
 */
async function settleActive(
  client: PlayerOneAdminClient,
  bindingId: string,
): Promise<Pick<AppUrlBinding, "notRouting">> {
  try {
    const updated = await client.updateBinding(bindingId, true);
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

/**
 * Release a managed app's public addresses on permanent teardown.
 *
 * Stopping the site is the release (the plan counts sites, #188), keyed on the
 * port, so it works without a bindingId. Since ADR-056 rule 12 the stop removes
 * every address on the port, a person's own domain included (its claim stays
 * the organization's, free to bind elsewhere), so the addresses are listed
 * first and the caller names them. Failures are reported, not swallowed.
 */
export async function releasePublicAllocation(
  binding: AppUrlBinding | undefined,
  client: PlayerOneAdminClient,
): Promise<{ released: string[]; errors: string[] }> {
  if (!binding) {
    return { released: [], errors: [] };
  }
  let onPort: string[] | undefined;
  const errors: string[] = [];
  try {
    onPort = (await client.getBindings()).filter((b) => b.port === binding.port).map((b) => b.domain);
  } catch (error) {
    // Unknown: stop anyway, name the one address the record holds, and say the
    // list may be short, since the stop removes every address on the port.
    errors.push(
      `could not read the addresses on port ${binding.port} (${message(error)}); any other address there, a person's own domain included, also went`,
    );
  }
  if (onPort?.length === 0) {
    // Nothing is on the port (a person removed it): there is no site to stop.
    return { released: [], errors: [] };
  }
  try {
    await client.stopSite(binding.port);
  } catch (error) {
    return { released: [], errors: [`stop site on port ${binding.port}: ${message(error)}`] };
  }
  return { released: onPort ?? [binding.domain], errors };
}

/**
 * What fixes a binding the agent left wrong. Only the gateway's start reconciles
 * bindings, and only for the apps it starts (`shouldAutostart`): a stopped or
 * failed app is not checked.
 */
const NEXT_START =
  "The next gateway restart fixes it if the app is running then; a stopped or failed app is not checked until it runs again.";

const TURNED_OFF = "Turned off in the dashboard. It stays off until a person turns it on there.";

function removedView(domain: string): Record<string, unknown> {
  return {
    publicUrl: null,
    publicUrlProblem: `The address ${domain} was removed in the dashboard. The agent does not make it again; a person can give the app an address there.`,
  };
}

/**
 * What `hosting list` says about an app's public address. When the platform
 * answered (`live`), the site as it is now: its current name and on or off
 * state, read by id, so a rename or a person's change since the last gateway
 * start shows at once. Otherwise the record of the last gateway start, saying so.
 */
export function describePublicUrl(
  binding: AppUrlBinding | undefined,
  live: BindingResponse[] | undefined,
  appPort?: number,
): Record<string, unknown> {
  if (!binding) {
    return { publicUrl: null };
  }
  if (!live) {
    return {
      ...describeRecord(binding, appPort),
      publicUrlAsOf: "the last gateway start; the platform did not answer now",
    };
  }
  const own = findOwnBinding(live, binding);
  if (!own) {
    return removedView(binding.domain);
  }
  const others = live.filter((b) => b.port === own.port && b.id !== own.id).map((b) => `https://${b.domain}/`);
  const problem = !own.isActive
    ? turnedOffBySomeoneElse(own)
      ? TURNED_OFF
      : `Off: this address routes nothing. ${NEXT_START}`
    : appPort !== undefined && own.port !== appPort
      ? `This address points at port ${own.port}, not the app's port ${appPort}${binding.notRouting ? ` (${binding.notRouting.reason})` : ""}. ${NEXT_START}`
      : undefined;
  return {
    publicUrl: `https://${own.domain}/`,
    ...(own.status ? { publicUrlStatus: own.status } : {}),
    ...(others.length > 0 ? { otherPublicUrls: others } : {}),
    ...(problem ? { publicUrlRouting: false as const, publicUrlProblem: problem } : {}),
  };
}

/** The record of the last gateway start, for when the platform did not answer. */
function describeRecord(binding: AppUrlBinding, appPort?: number): Record<string, unknown> {
  if (binding.personChange?.kind === "removed") {
    return removedView(binding.domain);
  }
  return {
    publicUrl: `https://${binding.domain}/`,
    ...(binding.personChange?.kind === "off"
      ? { publicUrlRouting: false as const, publicUrlProblem: TURNED_OFF }
      : binding.notRouting
        ? {
            publicUrlRouting: false as const,
            publicUrlProblem: `Not currently routing: ${binding.notRouting.reason}. This address reaches the platform instead of the app. ${NEXT_START}`,
          }
        : binding.unchecked
          ? {
              publicUrlUnchecked: `The last gateway start could not check this address (${binding.unchecked.reason}). ${
                appPort !== undefined && binding.port !== appPort
                  ? `It was last set to port ${binding.port} and the app now runs on port ${appPort}, so it may not reach the app. ${NEXT_START}`
                  : "Nothing was changed, so it most likely works; open it to be sure."
              }`,
            }
          : {}),
  };
}

/**
 * The platform's bindings for `hosting list`, when any app has a public address
 * and the platform answers in time; otherwise undefined, and the list answers
 * from the record alone.
 */
export async function liveBindingsFor(
  mounts: Iterable<{ app?: { urlBinding?: AppUrlBinding } }>,
  client: PlayerOneAdminClient | undefined = createPlayerOneAdminClientFromEnv(),
): Promise<BindingResponse[] | undefined> {
  if (!client || ![...mounts].some((mount) => mount.app?.urlBinding)) {
    return undefined;
  }
  return client.getBindings({ timeoutMs: LIVE_BINDINGS_WAIT_MS }).catch(() => undefined);
}
