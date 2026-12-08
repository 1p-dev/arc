import type { PurposeListRow, PurposeLists } from "@/gateway/modelPurposesApi";
import { hasAccount } from "@/components/settings/model-lists/kind-rows";
import { unusableText } from "@/components/settings/model-lists/purposes";

/**
 * The one service that transcribes voice notes and live dictation (T-1207, Frank 7 Dec: "why isnt there an option to
 * easily select that in the voice settings?"). It is no setting of its own: voice notes read the `transcription` list,
 * live dictation and calls read `call-listening`, and picking a service puts that provider's rows first on both,
 * through the same order write the lists' own drag uses. A provider is offered only when it can serve on both lists
 * now, so the pick never leaves dictation with nothing. Nothing here writes a switch: a row that is off, or used only
 * when picked, is named with why and left alone (turning one on can add spend, which is the operator's call).
 */

export type ServiceKind = "transcription" | "call-listening";

/** What each list is for, in the operator's words. */
export const SERVICE_USE: Record<ServiceKind, string> = {
  transcription: "voice notes",
  "call-listening": "live dictation and calls",
};

const KINDS: ServiceKind[] = ["transcription", "call-listening"];

export type ServiceChoice = {
  provider: string;
  name: string;
  /** It can serve on both lists now. */
  offered: boolean;
  /** When it is not offered: why, in one sentence. */
  why?: string;
};

export type ServiceLists = Record<ServiceKind, PurposeLists | undefined>;

type Standing = "ok" | "missing" | "unusable" | "picked-only" | "off";

type ProviderStanding = { standing: Standing; reason?: string; name: string };

const RANK: Record<Standing, number> = { ok: 0, unusable: 1, "picked-only": 2, off: 3, missing: 4 };

function title(row: PurposeListRow): string {
  return row.label ?? row.provider;
}

/** How each provider stands on one list: the best of its rows. A provider never connected has no row to name. */
function standings(lists: PurposeLists | undefined, titleOf: (row: PurposeListRow) => string): Map<string, ProviderStanding> {
  const found = new Map<string, ProviderStanding>();
  const note = (row: PurposeListRow, standing: Standing, reason?: string) => {
    const name = titleOf(row);
    const had = found.get(row.provider);
    if (!had || RANK[standing] < RANK[had.standing]) found.set(row.provider, { standing, reason, name });
  };
  for (const row of lists?.routable ?? []) {
    if (!hasAccount(row)) continue;
    if (row.usable) note(row, "ok");
    else note(row, "unusable", unusableText(row.reason));
  }
  for (const row of lists?.notRoutable ?? []) if (hasAccount(row)) note(row, "picked-only");
  for (const row of lists?.off ?? []) if (hasAccount(row)) note(row, "off");
  return found;
}

function whyNot(stands: Record<ServiceKind, ProviderStanding | undefined>): string {
  const parts: string[] = [];
  for (const kind of KINDS) {
    const stand = stands[kind];
    const use = SERVICE_USE[kind];
    if (stand?.standing === "ok") continue;
    if (!stand || stand.standing === "missing") parts.push(`it has no model for ${use}`);
    else if (stand.standing === "picked-only") parts.push(`it is only used when you pick it for ${use}`);
    else if (stand.standing === "off") parts.push(`it is turned off for ${use}`);
    else parts.push(`for ${use}: ${(stand.reason ?? "it cannot serve").replace(/\.$/, "").replace(/^./, (c) => c.toLowerCase())}`);
  }
  return parts.length ? parts.join("; ").replace(/^./, (c) => c.toUpperCase()) + "." : "";
}

/** Every provider on either list that has an account, offered or not, in the order voice notes try them. */
export function serviceChoices(lists: ServiceLists, titleOf: (row: PurposeListRow) => string = title): ServiceChoice[] {
  const byKind = {
    transcription: standings(lists.transcription, titleOf),
    "call-listening": standings(lists["call-listening"], titleOf),
  };
  const order: string[] = [];
  for (const kind of KINDS) {
    for (const key of [...byKind[kind].keys()]) if (!order.includes(key)) order.push(key);
  }
  return order.map((provider) => {
    const stands = {
      transcription: byKind.transcription.get(provider),
      "call-listening": byKind["call-listening"].get(provider),
    };
    const name = stands.transcription?.name ?? stands["call-listening"]?.name ?? provider;
    const offered = KINDS.every((kind) => stands[kind]?.standing === "ok");
    return offered ? { provider, name, offered } : { provider, name, offered, why: whyNot(stands) };
  });
}

/** The provider whose usable row is first on a list: the one that serves it now. */
export function firstServing(lists: PurposeLists | undefined): PurposeListRow | undefined {
  return (lists?.routable ?? []).find((row) => hasAccount(row) && row.usable);
}

export type ServiceNow =
  | { state: "same"; provider: string; name: string }
  /** No live service can serve: dictation falls back to the voice notes service in short chunks, and calls have nothing to listen with. */
  | { state: "chunked-only"; provider: string; name: string }
  | { state: "mixed"; byKind: Record<ServiceKind, { provider: string; name: string } | null> }
  | { state: "none" };

/** What serves each list now, and whether it is one service. */
export function serviceNow(lists: ServiceLists, titleOf: (row: PurposeListRow) => string = title): ServiceNow {
  const first = {} as Record<ServiceKind, { provider: string; name: string } | null>;
  for (const kind of KINDS) {
    const row = firstServing(lists[kind]);
    first[kind] = row ? { provider: row.provider, name: titleOf(row) } : null;
  }
  const a = first.transcription;
  const b = first["call-listening"];
  if (!a && !b) return { state: "none" };
  if (a && !b) return { state: "chunked-only", provider: a.provider, name: a.name };
  if (a && b && a.provider === b.provider) return { state: "same", provider: a.provider, name: a.name };
  return { state: "mixed", byKind: first };
}

/** A list's order with the provider's rows first (its usable ones leading), the rest as they were. */
export function orderWithFirst(lists: PurposeLists | undefined, provider: string): string[] {
  const keys = (lists?.routable ?? []).slice();
  const mine = keys.filter((row) => row.provider === provider);
  mine.sort((a, b) => Number(b.usable) - Number(a.usable));
  const rest = keys.filter((row) => row.provider !== provider);
  return [...mine, ...rest].map((row) => row.key);
}

/** The lists whose order changes if `provider` is picked, so a pick that changes nothing writes nothing. */
export function changedKinds(lists: ServiceLists, provider: string): ServiceKind[] {
  return KINDS.filter((kind) => {
    const now = (lists[kind]?.routable ?? []).map((row) => row.key);
    const next = orderWithFirst(lists[kind], provider);
    return now.length !== next.length || now.some((key, at) => key !== next[at]);
  });
}
