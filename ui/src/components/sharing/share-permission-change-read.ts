/**
 * The `share` change on an agent's approval card (D7), read once from the
 * entry's `change`: the canon's `ShareRequestChange` (files-and-wake's), with
 * every pick reduced to its workspace and path (a `title` is never read,
 * finding 13) and an `ask` reduced to its host (a `link` is never read,
 * finding 29). Drawn by `share-permission-change.tsx`.
 */

import { asRow, readArray, readFinite, readId, readString, type Row } from "./wire-read";

export type SharePick = { workspaceId: string; path: string; workspaceName: string | null };

export type ShareChange =
  | { action: "create"; shareKind: "files"; name: string; documents: SharePick[]; expiresInDays: number | null }
  | { action: "create"; shareKind: "chat"; name: string; expiresInDays: number | null; maxUses: number | null }
  | { action: "create"; shareKind: "agent"; name: string; agentId: string; terms: Array<[string, string]> }
  | {
      action: "create";
      shareKind: "readonly";
      name: string;
      includeToolDetails: boolean;
      operatorLabel: "name" | "operator";
      expiresInDays: number | null;
      live: boolean;
      access: "anyone" | "signed_in";
      includeFiles: boolean;
      files: SharePick[];
    }
  | { action: "add"; shareName: string; documents: SharePick[] }
  | { action: "invite"; shareName: string; to: { kind: "member" | "paired"; name: string } }
  | { action: "ask"; linkHost: string; agentName: string; from: string | null }
  | { action: "awake"; shareName: string; sender: { name: string } | "anyone" }
  | { action: "update"; shareName: string | null; chips: string[] };

function readPicks(value: unknown): SharePick[] {
  const picks: SharePick[] = [];
  for (const item of readArray(value)) {
    const row = asRow(item);
    const workspaceId = row ? readId(row.workspaceId) : null;
    const path = row ? readId(row.path) : null;
    // A `title` on a pick is never read (finding 13).
    if (row && workspaceId && path) picks.push({ workspaceId, path, workspaceName: readId(row.workspaceName) });
  }
  return picks;
}

function days(value: unknown): number | null {
  const n = readFinite(value);
  return n !== null && n > 0 ? n : null;
}

function termValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null) return "none";
  try {
    return JSON.stringify(value);
  } catch {
    return "?";
  }
}

export function expiryWords(expiresInDays: number | null): string {
  if (expiresInDays === null) return "No expiry";
  return expiresInDays === 1 ? "Expires in 1 day" : `Expires in ${expiresInDays} days`;
}

function updateChips(raw: Row): string[] {
  const chips: string[] = [];
  if (raw.dailyWakeLimit !== undefined) {
    const limit = readFinite(raw.dailyWakeLimit);
    chips.push(limit === null ? "Daily wakes: no limit" : `Daily wakes: ${limit}`);
  }
  const patch = asRow(raw.patch) ?? {};
  if (patch.expiresInDays !== undefined) chips.push(expiryWords(days(patch.expiresInDays)));
  for (const doc of readArray(patch.documents)) {
    const row = asRow(doc);
    const filename = row ? readId(row.filename) : null;
    if (row && filename) chips.push(`${filename}: ${row.state === "on" ? "on" : "off"}`);
  }
  const agent = asRow(patch.agent);
  if (agent) for (const [key, value] of Object.entries(agent)) chips.push(`${key}: ${termValue(value)}`);
  return chips;
}

/** The share change on a permission request's entry, or null when it is not one the card can read. */
export function readShareChange(value: unknown): ShareChange | null {
  const raw = asRow(value);
  if (!raw || raw.kind !== "share") return null;
  switch (raw.action) {
    case "create":
      if (raw.shareKind === "chat") {
        const maxUses = readFinite(raw.maxUses);
        return { action: "create", shareKind: "chat", name: readString(raw.name), expiresInDays: days(raw.expiresInDays), maxUses: maxUses && maxUses > 0 ? maxUses : null };
      }
      if (raw.shareKind === "readonly") {
        return {
          action: "create",
          shareKind: "readonly",
          name: readString(raw.name),
          includeToolDetails: raw.includeToolDetails === true,
          operatorLabel: raw.operatorLabel === "operator" ? "operator" : "name",
          expiresInDays: days(raw.expiresInDays),
          live: raw.live === true,
          access: raw.access === "signed_in" ? "signed_in" : "anyone",
          includeFiles: raw.includeFiles === true,
          files: readPicks(raw.files),
        };
      }
      if (raw.shareKind === "agent") {
        const terms = Object.entries(asRow(raw.terms) ?? {}).map(([key, v]): [string, string] => [key, termValue(v)]);
        return { action: "create", shareKind: "agent", name: readString(raw.name), agentId: readString(raw.agentId), terms };
      }
      return { action: "create", shareKind: "files", name: readString(raw.name), documents: readPicks(raw.documents), expiresInDays: days(raw.expiresInDays) };
    case "add":
      return { action: "add", shareName: readString(raw.shareName), documents: readPicks(raw.documents) };
    case "invite": {
      const to = asRow(raw.to) ?? {};
      return { action: "invite", shareName: readString(raw.shareName), to: { kind: to.kind === "paired" ? "paired" : "member", name: readString(to.name) } };
    }
    case "ask":
      // Only the host: a `link` field, if one were ever there, is not read (finding 29).
      return { action: "ask", linkHost: readString(raw.linkHost), agentName: readString(raw.agentName), from: readId(raw.from) };
    case "awake": {
      const sender = asRow(raw.sender);
      return { action: "awake", shareName: readString(raw.shareName), sender: sender ? { name: readString(sender.name) } : "anyone" };
    }
    case "update":
      return { action: "update", shareName: readId(raw.shareName), chips: updateChips(raw) };
    case "wake-limit":
      // The chat's daily limit raised (Q16): a chat, not a share.
      return { action: "update", shareName: null, chips: updateChips({ dailyWakeLimit: raw.dailyWakeLimit ?? null }) };
    default:
      return null;
  }
}

