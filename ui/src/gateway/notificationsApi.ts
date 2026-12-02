/**
 * Shared notification channel declarations, contact modes, and per-row channel
 * test RPCs (notifications plan Steps 2–3, N-06 & N-11).
 *
 * Single source of truth for wire shapes and formatting shared across
 * Admin > Alerts, Manage > Contacts, Admin > Connections, and OperatorInbox.
 * Zero hardcoded channel lists: every channel's label, addressing fields,
 * testability, and live availability come from `notifications.channels.list`.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GatewayClient } from "@/gateway/client";

// ---------------------------------------------------------------------------
// Channel declaration types (`notifications.channels.list`)
// ---------------------------------------------------------------------------

export type NotificationAddressField = {
  readonly key: string;
  readonly label: string;
  readonly placeholder?: string;
  readonly optional?: boolean;
};

export type NotificationAddressing =
  | {
      readonly kind: "configured";
      readonly fields: readonly NotificationAddressField[];
      readonly multiple: boolean;
    }
  | {
      readonly kind: "self-registered";
      readonly unit: "device" | "browser";
    };

export type NotificationPayloadPolicy = {
  readonly content: "full" | "pointer-only" | "pointer-or-preview";
  readonly markdown: boolean;
};

export type NotificationAnswerMode = "open-item" | "buttons" | "native-reply" | "text-reply";

export type NotificationAnswering = {
  readonly modes: readonly NotificationAnswerMode[];
  readonly maxOptionButtons?: number;
  readonly buttonDispatch?: "interactive-handler" | "inbound-message" | "gateway-rpc";
};

export type NotificationNavigation = {
  readonly openItem: boolean;
  readonly openChat: boolean;
  readonly openFreshChat: boolean;
};

export type NotificationAvailability = { readonly ok: true } | { readonly ok: false; readonly reason?: string };

export type NotificationChannelDeclaration = {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly hidden?: boolean;
  readonly addressing: NotificationAddressing;
  readonly payload: NotificationPayloadPolicy;
  readonly answering: NotificationAnswering;
  readonly canUpdate: boolean;
  readonly navigation: NotificationNavigation;
  readonly testable: boolean;
  readonly availability: NotificationAvailability;
};

// ---------------------------------------------------------------------------
// Modes types (`contacts.modes.*` + `contacts.modes.changed`)
// ---------------------------------------------------------------------------

export type NotificationLevel = "urgent" | "normal" | "low";
export type NotificationStrategy = "all-at-once" | "best-one" | "one-after-another";
export type ModeChannelRef = string;

export const NOTIFICATION_LEVEL_ORDER: readonly NotificationLevel[] = ["urgent", "normal", "low"];
export const NOTIFICATION_STRATEGY_ORDER: readonly NotificationStrategy[] = [
  "all-at-once",
  "best-one",
  "one-after-another",
];
export const DEFAULT_STEP_WAIT_MS = 10 * 60_000;
export const CONTACTS_MODES_CHANGED_EVENT = "contacts.modes.changed";

export type ModeLevelRule = {
  readonly channels: readonly ModeChannelRef[];
  readonly strategy: NotificationStrategy;
  readonly stepWaitMs?: number;
};

export type ModeRoutingTable = {
  readonly urgent: ModeLevelRule;
  readonly normal: ModeLevelRule;
  readonly low: ModeLevelRule;
};

export type ContactNotificationMode = {
  readonly id: string;
  readonly contactId: string;
  readonly name: string;
  readonly builtIn: boolean;
  readonly routing: ModeRoutingTable;
  readonly instructions: string;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type ModeActor = {
  readonly kind: "operator" | "agent" | "system";
  readonly id?: string;
  readonly label?: string;
};

export type ActiveContactMode = {
  readonly contactId: string;
  readonly modeId: string | null;
  readonly modeName: string;
  readonly overrideRouting?: ModeRoutingTable;
  readonly overrideInstructions?: string;
  readonly setBy: ModeActor;
  readonly setAt: string;
  readonly endsAt?: string;
  readonly previousModeId?: string | null;
  readonly previousEndsAt?: string;
};

export type ModeWarning = {
  readonly code: "urgent_goes_nowhere" | string;
  readonly message: string;
};

export type ContactModesListResult = {
  readonly contactId: string;
  readonly modes: readonly ContactNotificationMode[];
  readonly active: ActiveContactMode | null;
};

export type SaveContactModeResult = {
  readonly mode: ContactNotificationMode;
  readonly warnings: readonly ModeWarning[];
};

export type SwitchContactModeResult = {
  readonly active: ActiveContactMode;
  readonly previous: ActiveContactMode | null;
  readonly warnings: readonly ModeWarning[];
};

export type EndContactModeResult = {
  readonly active: ActiveContactMode | null;
  readonly ended: boolean;
};

export type TestContactChannelResult = {
  readonly ok: boolean;
  readonly channel: string;
  readonly rowId?: string;
  readonly error?: string;
  readonly availabilityReason?: string;
};

export type OperatorCardChannelRow = {
  readonly id: string;
  readonly contactId?: string;
  readonly channel: string;
  readonly account?: string | null;
  readonly address: string;
  readonly label?: string | null;
  readonly targetMetadata?: Readonly<Record<string, string>> | null;
  readonly selfRegistered?: boolean;
  readonly verified: boolean;
  readonly verifiedBy?: string | null;
  readonly verifiedAt?: string | null;
};

// ---------------------------------------------------------------------------
// Gateway call helpers
// ---------------------------------------------------------------------------

type GatewayLike = Pick<GatewayClient, "request" | "on"> | {
  request?: GatewayClient["request"];
  on?: GatewayClient["on"];
};

function extractRpcError(res: { payload?: unknown; error?: { message?: string } }, fallback: string): string {
  const payload = (res.payload ?? {}) as { error?: string; message?: string };
  return payload.message ?? payload.error ?? res.error?.message ?? fallback;
}

export async function listNotificationChannels(
  gw: GatewayLike,
  opts?: { includeHidden?: boolean },
): Promise<NotificationChannelDeclaration[]> {
  if (typeof gw?.request !== "function") return [];
  const res = await gw.request("notifications.channels.list", opts?.includeHidden ? { includeHidden: true } : {});
  if (!res.ok) {
    throw new Error(extractRpcError(res, "Couldn't load notification channels."));
  }
  const payload = (res.payload ?? {}) as { channels?: unknown };
  return Array.isArray(payload.channels) ? (payload.channels as NotificationChannelDeclaration[]) : [];
}

export async function testContactChannel(
  gw: GatewayLike,
  params: { contactId?: string; rowId?: string; channel?: string },
): Promise<TestContactChannelResult> {
  if (typeof gw?.request !== "function") {
    return { ok: false, channel: params.channel ?? "", rowId: params.rowId, error: "gateway_unavailable" };
  }
  const res = await gw.request("contacts.channels.test", params);
  const payload = (res.payload ?? {}) as Partial<TestContactChannelResult> & { message?: string };
  if (res.ok && payload.ok === true) {
    return {
      ok: true,
      channel: payload.channel ?? params.channel ?? "",
      ...(payload.rowId ? { rowId: payload.rowId } : params.rowId ? { rowId: params.rowId } : {}),
    };
  }
  return {
    ok: false,
    channel: payload.channel ?? params.channel ?? "",
    ...(payload.rowId ? { rowId: payload.rowId } : params.rowId ? { rowId: params.rowId } : {}),
    error: payload.error ?? payload.message ?? (res.error as { message?: string } | undefined)?.message ?? "send_failed",
    ...(payload.availabilityReason ? { availabilityReason: payload.availabilityReason } : {}),
  };
}

export async function listContactModes(gw: GatewayLike, contactId?: string): Promise<ContactModesListResult> {
  if (typeof gw?.request !== "function") {
    return { contactId: contactId ?? "", modes: [], active: null };
  }
  const res = await gw.request("contacts.modes.list", contactId ? { contactId } : {});
  if (!res.ok) {
    throw new Error(extractRpcError(res, "Couldn't load notification modes."));
  }
  const payload = (res.payload ?? {}) as Partial<ContactModesListResult>;
  return {
    contactId: typeof payload.contactId === "string" ? payload.contactId : (contactId ?? ""),
    modes: Array.isArray(payload.modes) ? payload.modes : [],
    active: payload.active ?? null,
  };
}

export async function createContactMode(
  gw: GatewayLike,
  params: { contactId?: string; name: string; routing: ModeRoutingTable; instructions?: string },
): Promise<SaveContactModeResult> {
  if (typeof gw?.request !== "function") throw new Error("Gateway not connected.");
  const res = await gw.request("contacts.modes.create", params);
  if (!res.ok) throw new Error(extractRpcError(res, "Couldn't create mode."));
  const payload = (res.payload ?? {}) as SaveContactModeResult;
  return { mode: payload.mode, warnings: Array.isArray(payload.warnings) ? payload.warnings : [] };
}

export async function updateContactMode(
  gw: GatewayLike,
  params: {
    contactId?: string;
    modeId: string;
    name?: string;
    routing?: ModeRoutingTable;
    instructions?: string;
  },
): Promise<SaveContactModeResult> {
  if (typeof gw?.request !== "function") throw new Error("Gateway not connected.");
  const res = await gw.request("contacts.modes.update", params);
  if (!res.ok) throw new Error(extractRpcError(res, "Couldn't save mode."));
  const payload = (res.payload ?? {}) as SaveContactModeResult;
  return { mode: payload.mode, warnings: Array.isArray(payload.warnings) ? payload.warnings : [] };
}

export async function deleteContactMode(
  gw: GatewayLike,
  params: { contactId?: string; modeId: string },
): Promise<{ deleted: boolean }> {
  if (typeof gw?.request !== "function") throw new Error("Gateway not connected.");
  const res = await gw.request("contacts.modes.delete", params);
  if (!res.ok) throw new Error(extractRpcError(res, "Couldn't delete mode."));
  const payload = (res.payload ?? {}) as { deleted?: boolean };
  return { deleted: Boolean(payload.deleted) };
}

export async function switchContactMode(
  gw: GatewayLike,
  params: { contactId?: string; modeId: string; endsAt?: string },
): Promise<SwitchContactModeResult> {
  if (typeof gw?.request !== "function") throw new Error("Gateway not connected.");
  const res = await gw.request("contacts.modes.switch", params);
  if (!res.ok) throw new Error(extractRpcError(res, "Couldn't switch mode."));
  const payload = (res.payload ?? {}) as SwitchContactModeResult;
  return {
    active: payload.active,
    previous: payload.previous ?? null,
    warnings: Array.isArray(payload.warnings) ? payload.warnings : [],
  };
}

export async function endContactMode(gw: GatewayLike, contactId?: string): Promise<EndContactModeResult> {
  if (typeof gw?.request !== "function") throw new Error("Gateway not connected.");
  const res = await gw.request("contacts.modes.end", contactId ? { contactId } : {});
  if (!res.ok) throw new Error(extractRpcError(res, "Couldn't end mode early."));
  const payload = (res.payload ?? {}) as EndContactModeResult;
  return { active: payload.active ?? null, ended: Boolean(payload.ended) };
}

// ---------------------------------------------------------------------------
// Pure formatting & channel-agnostic helpers
// ---------------------------------------------------------------------------

export function formatStrategyLabel(strategy: NotificationStrategy): string {
  switch (strategy) {
    case "all-at-once":
      return "All at once";
    case "best-one":
      return "Best one";
    case "one-after-another":
      return "One after another";
  }
}

export function formatAvailabilityBadge(declaration: NotificationChannelDeclaration): {
  label: string;
  available: boolean;
  reason?: string;
} {
  if (declaration.availability.ok) {
    if (declaration.addressing.kind === "self-registered") {
      if (declaration.addressing.unit === "browser") {
        return { label: "Browser connected", available: true };
      }
      if (declaration.addressing.unit === "device") {
        return { label: "Phone registered", available: true };
      }
    }
    return { label: "Available", available: true };
  }
  const reason = declaration.availability.reason?.trim() || "unavailable";
  return {
    label: formatAvailabilityReasonText(reason),
    available: false,
    reason,
  };
}

export function formatAvailabilityReasonText(reason: string): string {
  switch (reason) {
    case "no_browser_connected":
      return "No browser connected";
    case "no_phone_registered":
      return "No phone registered";
    case "not_configured":
      return "Not configured";
    case "disabled":
      return "Disabled";
    case "channel_not_registered":
      return "Not registered";
    case "availability_check_failed":
      return "Status unavailable";
    default:
      return reason.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
  }
}

export function formatModeActor(actor: ModeActor | null | undefined): string {
  if (!actor) return "System";
  if (actor.kind === "operator") return actor.label?.trim() || "You";
  if (actor.label?.trim()) return actor.label.trim();
  if (actor.id?.trim()) return actor.id.trim();
  return actor.kind === "agent" ? "Agent" : "System";
}

export function formatModeUntil(
  endsAt: string | undefined,
  nowMs: number = Date.now(),
): { short: string; full: string } | null {
  if (!endsAt) return null;
  const targetMs = Date.parse(endsAt);
  if (!Number.isFinite(targetMs)) return null;
  const date = new Date(targetMs);
  const timeStr = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) {
    return { short: `until ${timeStr}`, full: `until ${timeStr} (ending)` };
  }
  const mins = Math.ceil(diffMs / 60_000);
  if (mins < 60) {
    return { short: `until ${timeStr}`, full: `until ${timeStr} (${mins}m left)` };
  }
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  const rel = remMins > 0 ? `${hrs}h ${remMins}m left` : `${hrs}h left`;
  return { short: `until ${timeStr}`, full: `until ${timeStr} (${rel})` };
}

export function primaryAddressField(
  declaration: Pick<NotificationChannelDeclaration, "addressing"> | undefined,
): NotificationAddressField | undefined {
  if (!declaration || declaration.addressing.kind !== "configured") return undefined;
  return declaration.addressing.fields.find((f) => !f.optional) ?? declaration.addressing.fields[0];
}

/**
 * Legacy primary target key aliases preserved alongside declared `addressFields`
 * (`#674` P3-3) so existing config readers and forms see both keys cleanly.
 */
const LEGACY_FIELD_KEY_BY_CHANNEL: Readonly<Record<string, string>> = {
  email: "to",
  whatsapp: "jid",
  telegram: "chat_id",
};

/**
 * Build the `contacts.channels.add` / `update` target payload from a
 * declaration's `addressing.fields` values while preserving legacy target
 * metadata keys (`to` / `jid` / `chat_id`) alongside declared fields.
 */
export function buildChannelRowTargetPayload(
  declaration: NotificationChannelDeclaration,
  values: Readonly<Record<string, string>>,
  existingTargetMetadata?: Readonly<Record<string, string>> | null,
): {
  address: string;
  account: string | null;
  label: string | null;
  targetMetadata: Record<string, string> | null;
} | null {
  if (declaration.addressing.kind !== "configured") return null;
  const primary = primaryAddressField(declaration);
  const primaryKey = primary?.key ?? "address";
  const address = (values[primaryKey] ?? values.address ?? "").trim();
  if (!address) return null;

  const account = (values.account ?? "").trim() || null;
  const label = (values.label ?? "").trim() || null;

  const metadata: Record<string, string> = {};
  if (existingTargetMetadata) {
    for (const [k, v] of Object.entries(existingTargetMetadata)) {
      if (typeof v === "string" && v.trim()) {
        metadata[k] = v.trim();
      }
    }
  }
  for (const field of declaration.addressing.fields) {
    if (field.key === primaryKey || field.key === "account" || field.key === "label") continue;
    const val = (values[field.key] ?? "").trim();
    if (val) metadata[field.key] = val;
    else delete metadata[field.key];
  }
  // Preserve legacy alias key (e.g. email -> `to`, whatsapp -> `jid`, telegram -> `chat_id`)
  // alongside the declared primary key when they differ or when previously present.
  const channelId = declaration.id.trim().toLowerCase();
  const legacyKey = LEGACY_FIELD_KEY_BY_CHANNEL[channelId];
  if (legacyKey) {
    metadata[legacyKey] = address;
  }
  if (primaryKey !== "address") {
    metadata[primaryKey] = address;
  }

  return {
    address,
    account,
    label,
    targetMetadata: Object.keys(metadata).length > 0 ? metadata : null,
  };
}

/** True when an operator card row is vouched for by the operator (or self-registered). */
export function isOperatorRowVerified(row: Pick<OperatorCardChannelRow, "selfRegistered" | "verified" | "verifiedBy">): boolean {
  return row.selfRegistered === true || (row.verified && row.verifiedBy === "operator");
}

/**
 * Client-side preview of A8 (`urgent_goes_nowhere`) matching `evaluateModeWarnings`:
 * true when the Urgent rule resolves to zero currently reachable operator rows.
 */
export function evaluateUrgentGoesNowhere(
  routing: ModeRoutingTable,
  declarations: readonly NotificationChannelDeclaration[],
  operatorRows: readonly OperatorCardChannelRow[],
): ModeWarning | null {
  const refs = routing.urgent.channels;
  if (refs.length === 0) {
    return {
      code: "urgent_goes_nowhere",
      message: "Urgent notifications will not reach any available channel currently on your card (inbox only).",
    };
  }
  const declById = new Map(declarations.map((d) => [d.id.toLowerCase(), d]));
  const reachableChannelIds = new Set<string>();
  const reachableRowIds = new Set<string>();

  for (const decl of declarations) {
    if (decl.addressing.kind === "self-registered" && decl.availability.ok) {
      reachableChannelIds.add(decl.id.toLowerCase());
      reachableRowIds.add(`self:${decl.id.toLowerCase()}`);
    }
  }
  for (const row of operatorRows) {
    const channelId = row.channel.trim().toLowerCase();
    const decl = declById.get(channelId);
    const available = decl ? decl.availability.ok : true;
    if (available && isOperatorRowVerified(row)) {
      reachableChannelIds.add(channelId);
      reachableRowIds.add(row.id);
    }
  }

  const reachesAny = refs.some((rawRef) => {
    const ref = rawRef.trim();
    if (ref === "*") return reachableChannelIds.size > 0;
    if (ref.startsWith("row:")) return reachableRowIds.has(ref.slice(4));
    return reachableChannelIds.has(ref.toLowerCase());
  });

  if (reachesAny) return null;
  return {
    code: "urgent_goes_nowhere",
    message: "Urgent notifications will not reach any available channel currently on your card (inbox only).",
  };
}

// ---------------------------------------------------------------------------
// React hooks
// ---------------------------------------------------------------------------

/**
 * Subscribe to the active contact mode (defaults to primary operator card)
 * via `contacts.modes.list` + live `contacts.modes.changed` events.
 * Gracefully degrades to `null` on mocked/older gateways.
 */
export function useActiveContactMode(gw: GatewayLike, contactId?: string): {
  active: ActiveContactMode | null;
  modes: readonly ContactNotificationMode[];
  resolvedContactId: string;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
} {
  const hasRequest = typeof gw?.request === "function";
  const hasOn = typeof gw?.on === "function";
  const gwRef = useRef(gw);
  gwRef.current = gw;

  const [active, setActive] = useState<ActiveContactMode | null>(null);
  const [modes, setModes] = useState<readonly ContactNotificationMode[]>([]);
  const [resolvedContactId, setResolvedContactId] = useState<string>(contactId ?? "");
  const [loading, setLoading] = useState<boolean>(hasRequest);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!hasRequest || typeof gwRef.current?.request !== "function") {
      setLoading(false);
      return;
    }
    try {
      const result = await listContactModes(gwRef.current, contactId);
      if (!mountedRef.current) return;
      setModes(result.modes);
      setActive(result.active);
      setResolvedContactId(result.contactId);
      setError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : "Couldn't load notification modes.");
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [contactId, hasRequest]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!hasOn || typeof gwRef.current?.on !== "function") return;
    return gwRef.current.on(CONTACTS_MODES_CHANGED_EVENT, () => {
      void refresh();
    });
  }, [hasOn, refresh]);

  // Refresh once when a timed mode's `endsAt` elapses so countdown/state never goes stale.
  useEffect(() => {
    if (!active?.endsAt) return;
    const endsMs = Date.parse(active.endsAt);
    if (!Number.isFinite(endsMs)) return;
    const delayMs = endsMs - Date.now();
    if (delayMs <= 0) return;
    const timer = window.setTimeout(() => {
      void refresh();
    }, Math.min(delayMs + 500, 2_147_000_000));
    return () => window.clearTimeout(timer);
  }, [active?.endsAt, refresh]);

  return { active, modes, resolvedContactId, loading, error, refresh };
}

/**
 * Load live channel declarations from `notifications.channels.list`.
 */
export function useNotificationChannelDeclarations(gw: GatewayLike): {
  declarations: readonly NotificationChannelDeclaration[];
  byId: ReadonlyMap<string, NotificationChannelDeclaration>;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
} {
  const hasRequest = typeof gw?.request === "function";
  const gwRef = useRef(gw);
  gwRef.current = gw;

  const [declarations, setDeclarations] = useState<readonly NotificationChannelDeclaration[]>([]);
  const [loading, setLoading] = useState<boolean>(hasRequest);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!hasRequest || typeof gwRef.current?.request !== "function") {
      setLoading(false);
      return;
    }
    try {
      const list = await listNotificationChannels(gwRef.current);
      if (!mountedRef.current) return;
      setDeclarations(list);
      setError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : "Couldn't load notification channels.");
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [hasRequest]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const byId = useMemo(
    () => new Map(declarations.map((d) => [d.id.trim().toLowerCase(), d])),
    [declarations],
  );

  return { declarations, byId, loading, error, refresh };
}
