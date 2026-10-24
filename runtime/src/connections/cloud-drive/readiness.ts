import type { VaultSearchResult } from "../../vault/service.js";
import type { ByoOAuthConnectionAdapter } from "../byo-oauth/adapter.js";
import { optionalEmail } from "../google-workspace-config.js";
import type { CloudDriveReadiness, ConnectionCallerContext } from "../types.js";
import type { CloudDriveDescriptor, DriveProbe } from "./types.js";

/**
 * One verdict from the probes of every account the caller may use. Several
 * accounts always ask the user to choose (even when some are unhealthy: the
 * chosen one is probed again on its own); one healthy account is ready;
 * otherwise the most actionable failure wins.
 */
export function aggregateDriveReadiness(results: CloudDriveReadiness[]): CloudDriveReadiness {
  if (results.length === 0) {
    return { status: "missing_connection" };
  }
  if (results.length > 1) {
    return {
      status: "choose_account",
      accounts: results.flatMap((result) =>
        result.connectionId
          ? [
              {
                connectionId: result.connectionId,
                ...(result.accountEmail ? { accountEmail: result.accountEmail } : {}),
              },
            ]
          : [],
      ),
    };
  }
  const ready = results.filter((result) => result.status === "ready" && typeof result.connectionId === "string");
  if (ready.length === 1) {
    return ready[0];
  }
  for (const status of [
    "api_disabled",
    "drive_unavailable",
    "missing_scope",
    "reconnect_required",
    "temporarily_unavailable",
  ] as const) {
    const match = results.find((result) => result.status === status);
    if (match) {
      return match;
    }
  }
  return { status: "missing_connection" };
}

async function probeAccount(
  adapter: ByoOAuthConnectionAdapter,
  descriptor: CloudDriveDescriptor,
  item: VaultSearchResult,
  input: { caller: ConnectionCallerContext; fetch: typeof globalThis.fetch; timeoutMs: number },
): Promise<CloudDriveReadiness> {
  const hint = optionalEmail(item.provenance?.accountHint);
  const account = { connectionId: item.id, ...(hint ? { accountEmail: hint } : {}) };
  let probe: DriveProbe;
  try {
    const token = await adapter.accessToken({ connectionId: item.id, caller: input.caller });
    probe = await descriptor.probeDrive({
      accessToken: token.accessToken, // secret-scan-ok: trusted in-process projection, no literal secret
      fetch: input.fetch,
      timeoutMs: input.timeoutMs,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    return {
      status: message.includes("needs to be reconnected") ? "reconnect_required" : "temporarily_unavailable",
      ...account,
    };
  }
  if (probe.status !== "ready") {
    return { status: probe.status, ...account };
  }
  const accountEmail = probe.accountEmail ?? hint;
  return {
    status: "ready",
    connectionId: item.id,
    ...(accountEmail ? { accountEmail } : {}),
    remoteOptions: probe.remoteOptions,
  };
}

export async function cloudDriveReadiness(
  adapter: ByoOAuthConnectionAdapter,
  descriptor: CloudDriveDescriptor,
  input: {
    connectionId?: string;
    caller: ConnectionCallerContext;
    fetch: typeof globalThis.fetch;
    timeoutMs: number;
  },
): Promise<CloudDriveReadiness> {
  const items = await adapter.connectedItems({
    ...(input.connectionId ? { connectionId: input.connectionId } : {}),
    caller: input.caller,
  });
  if (items.length > 1) {
    // Several accounts: the user chooses before any of them is probed.
    return aggregateDriveReadiness(
      items.map((item) => {
        const accountEmail = optionalEmail(item.provenance?.accountHint);
        return { status: "ready", connectionId: item.id, ...(accountEmail ? { accountEmail } : {}) };
      }),
    );
  }
  return aggregateDriveReadiness(
    await Promise.all(items.map(async (item) => await probeAccount(adapter, descriptor, item, input))),
  );
}
