import { withTimeout, type ProviderLimitResetCall } from "player-one/plugin-sdk/provider-usage";
import {
  requestCliProxyManagement,
  resolveCliProxyManagementRoot,
  type CliProxyLimitResetVendor,
} from "./management-api.js";
import { lookupTransientCodexAccountId } from "./usage.js";
import { parseEnvelope } from "./vendor-usage.js";

/**
 * One request about an account's limit resets through the router's relay, as the account's provider plugin declared
 * it. `not_sent` when the router refused Arc's own key, before relaying anything; undefined when the relay gives no
 * telling what the vendor answered.
 */
export async function relayLimitResetCall(params: {
  routerRoot: string | undefined;
  managementAuth: string;
  vendor: CliProxyLimitResetVendor;
  provider: string;
  ref: string;
  call: ProviderLimitResetCall;
  ids: Readonly<Record<string, string>>;
  timeoutMs: number;
  fetchFn: typeof fetch;
}): Promise<{ status: number; body: unknown } | "not_sent" | undefined> {
  const root = resolveCliProxyManagementRoot(params.routerRoot);
  if (!root) {
    return "not_sent";
  }
  const accountId = lookupTransientCodexAccountId(root, params.ref);
  return await withTimeout(
    async (signal) => {
      const res = await requestCliProxyManagement({
        root,
        route: "vendorLimitReset",
        managementKey: params.managementAuth, // secret-scan-ok: runtime value from connection context
        fetchFn: params.fetchFn,
        signal,
        limitReset: {
          vendor: params.vendor,
          provider: params.provider,
          authIndex: params.ref,
          call: params.call,
          ids: params.ids,
          ...(accountId ? { accountId } : {}),
        },
      });
      if (res.status === 401 || res.status === 403) {
        return "not_sent";
      }
      const envelope = res.ok ? parseEnvelope((await res.json().catch(() => null)) as unknown) : null;
      return envelope ? { status: envelope.status_code, body: parseJson(envelope.body) } : undefined;
    },
    { timeoutMs: params.timeoutMs, label: "CLIProxyAPI limit resets" },
  );
}

function parseJson(text: string | undefined): unknown {
  try {
    return JSON.parse(text ?? "") as unknown;
  } catch {
    return undefined;
  }
}
