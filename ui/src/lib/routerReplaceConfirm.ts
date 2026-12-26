import { shortAddress } from "@/components/provider-detail/account-facts";

/**
 * Facts returned by `providers.get` / `providers.connect` when a CLIProxyAPI connection
 * already exists and replacing it requires a one-time confirmation (T-1212).
 */
export type RouterClientKeyKind = "minted" | "pasted" | "inline";

/** The chats set to the router's accounts (`runtime/src/gateway/server-methods/router-replace-chats.ts`). */
export interface RouterReplaceChats {
  total: number;
  /** How many of them another chat started: counted, not named. */
  helpers: number;
  named: Array<{ sessionKey: string; title?: string }>;
  /** Not all chats could be read, so the count may be short. */
  incomplete?: boolean;
}

export interface RouterReplaceConfirmFacts {
  provider: string;
  existingProfileId: string;
  existingBaseUrl?: string;
  keyLabel: string;
  keyLastChars?: string;
  clientKeyKind?: RouterClientKeyKind;
  isMintedKey: boolean;
  managementKeyLinked: boolean;
  syncedAccountCount: number;
  poolNames: string[];
  sameRouter?: boolean;
  chats?: RouterReplaceChats;
  fingerprint: string;
}

function parseChats(raw: unknown): RouterReplaceChats | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const c = raw as Record<string, unknown>;
  const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
  const named: RouterReplaceChats["named"] = [];
  for (const chat of Array.isArray(c.named) ? c.named : []) {
    const { sessionKey, title } = (chat ?? {}) as { sessionKey?: unknown; title?: unknown };
    if (typeof sessionKey !== "string" || !sessionKey.trim()) continue;
    named.push({ sessionKey, ...(typeof title === "string" && title.trim() ? { title: title.trim() } : {}) });
  }
  return {
    total: count(c.total),
    helpers: count(c.helpers),
    named,
    ...(c.incomplete === true ? { incomplete: true } : {}),
  };
}

export function parseRouterReplaceConfirmFacts(raw: unknown): RouterReplaceConfirmFacts | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const f = raw as Record<string, unknown>;
  if (
    typeof f.provider !== "string" ||
    typeof f.existingProfileId !== "string" ||
    typeof f.keyLabel !== "string" ||
    typeof f.isMintedKey !== "boolean" ||
    typeof f.managementKeyLinked !== "boolean" ||
    typeof f.syncedAccountCount !== "number" ||
    !Array.isArray(f.poolNames) ||
    typeof f.fingerprint !== "string" ||
    !f.fingerprint.trim()
  ) {
    return undefined;
  }
  const chats = parseChats(f.chats);
  return {
    provider: f.provider,
    existingProfileId: f.existingProfileId,
    ...(typeof f.existingBaseUrl === "string" && f.existingBaseUrl.trim()
      ? { existingBaseUrl: f.existingBaseUrl.trim() }
      : {}),
    keyLabel: f.keyLabel,
    ...(typeof f.keyLastChars === "string" && f.keyLastChars.trim()
      ? { keyLastChars: f.keyLastChars.trim() }
      : {}),
    ...(f.clientKeyKind === "minted" || f.clientKeyKind === "pasted" || f.clientKeyKind === "inline"
      ? { clientKeyKind: f.clientKeyKind }
      : {}),
    isMintedKey: f.isMintedKey,
    managementKeyLinked: f.managementKeyLinked,
    syncedAccountCount: f.syncedAccountCount,
    poolNames: f.poolNames.filter((name): name is string => typeof name === "string" && name.trim().length > 0),
    ...(typeof f.sameRouter === "boolean" ? { sameRouter: f.sameRouter } : {}),
    ...(chats ? { chats } : {}),
    fingerprint: f.fingerprint.trim(),
  };
}

/**
 * Format a router URL for concise display without a trailing `/v1` suffix:
 * "https://router.example.com/v1" -> "router.example.com"
 * "http://127.0.0.1:8317/v1" -> "http://127.0.0.1:8317"
 */
export function shortRouterAddress(baseUrl: string | undefined): string | undefined {
  if (!baseUrl?.trim()) return undefined;
  const shown = shortAddress(baseUrl.trim());
  if (!shown) return undefined;
  const stripped = shown.replace(/\/v1$/i, "");
  return stripped || shown;
}

/**
 * Name a connected router in the "X is connected" heading so the operator sees which router is connected.
 */
export function routerConnectedAccountName(baseName: string, baseUrl: string | undefined): string {
  const addr = shortRouterAddress(baseUrl);
  return addr ? `${baseName} (${addr})` : baseName;
}
