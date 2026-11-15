/**
 * The `share` kind of permission request (private-repo/1p/plans/shared-documents/ D7, D8;
 * security review findings 5, 11, 13 and 29): what an agent's widening share
 * action asks the operator for, how the card reads, and what the agent is told.
 *
 * The share arm of `permission-requests.ts`, in its own file because it is a
 * vocabulary of its own; that module imports it and owns the union. Only the
 * `share` tool raises this kind, after resolving everything it names, so the
 * change is what the operator sees and what `host.apply` does, and nothing a
 * model typed is re-read at apply time:
 *
 * - a document is picked by the tab it is open in AND the workspace path that
 *   tab showed, and the card names the path (finding 13): a pick carries no
 *   free title, and one whose stated title is not its basename is refused;
 * - a link to join is never in the change (finding 29): the tool keeps it in a
 *   side map by request id, and the change carries only its host and digest;
 * - the chat a request is about is the record's own session key, never a field
 *   the agent fills: a chat joined from an invite's link is joined from it.
 *
 * It imports only the public link's pure terms reader (`a2a/open/share-terms.ts`,
 * fold's, D29), so a public link's terms are refused here as the page refuses
 * them, with the same field name.
 */

import {
  normalizeAgentShareTerms,
  normalizeAgentShareUpdate,
  type AgentShareTerms,
  type AgentShareUpdate,
} from "../a2a/open/share-terms.js";
import { SHARE_INCOMING_FOLDER } from "../sharing/paths.js";

export const SHARE_TOOL_NAME = "share";

/** The widening actions the card can carry (`update` without a share is the chat's daily limit). */
export const SHARE_PERMISSION_ACTIONS = ["create", "add", "invite", "ask", "awake", "update", "wake-limit"] as const;
export type SharePermissionAction = (typeof SHARE_PERMISSION_ACTIONS)[number];

/** One document, as the tab showed it when the agent asked. */
export type ShareDocumentPick = { tabId: string; workspaceId: string; path: string };

export type ShareInviteTarget = { shareId: string; participantId: string; name: string };

export type ShareRequestUpdatePatch = {
  expiresInDays?: number | null;
  documents?: Array<{ filename: string; state: "on" | "off" }>;
  name?: string;
  showPresence?: boolean;
  /** A public link's settings (the `agent` kind, D29), in fold's shape. */
  agent?: AgentShareUpdate;
};

export type ShareRequestChange =
  | {
      kind: "share";
      action: "create";
      shareKind: "files";
      name: string;
      documents: ShareDocumentPick[];
      expiresInDays: number | null;
    }
  | {
      kind: "share";
      action: "create";
      shareKind: "agent";
      /** The card's name for the link: the sandboxed agent opened to anyone with its address. */
      name: string;
      agentId: string;
      terms: AgentShareTerms;
    }
  | {
      kind: "share";
      action: "create";
      shareKind: "readonly";
      /** The card's name for the copy: the chat's title. */
      name: string;
      includeToolDetails: boolean;
      operatorLabel: "name" | "operator";
      expiresInDays: number | null;
      /** Live: the page follows the chat after each turn. Only ever on through this card. */
      live: boolean;
      access: "anyone" | "signed_in";
      /** Offer files for preview: these, the chat's file tabs when the agent asked, fixed on the card. */
      includeFiles: boolean;
      files: Array<{ workspaceId: string; path: string }>;
    }
  | { kind: "share"; action: "add"; shareId: string; shareName: string; documents: ShareDocumentPick[] }
  | { kind: "share"; action: "invite"; shareId: string; shareName: string; to: ShareInviteTarget }
  | {
      kind: "share";
      action: "ask";
      /** `chat` for a chat invite's link (it names the host's agent), joined from this chat by fold's arm. */
      linkKind: "files" | "chat";
      linkHost: string;
      /** SHA-256 of the link, which `host.apply` checks the held link against. */
      linkDigest: string;
      agentId: string;
      agentName: string;
      from?: string;
    }
  | {
      kind: "share";
      action: "awake";
      shareId: string;
      shareName: string;
      sender: { instanceKey: string; name: string } | "anyone";
    }
  | { kind: "share"; action: "update"; shareId: string; shareName: string; patch: ShareRequestUpdatePatch }
  | { kind: "share"; action: "wake-limit"; dailyWakeLimit: number | null };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TAB_ID = /^[A-Za-z0-9_-]{1,64}$/;
const IDENT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const KEY_ID = /^[A-Za-z0-9_-]{8,128}$/;
const HOST = /^[a-z0-9.-]{1,253}(:\d{1,5})?$|^\[[0-9a-f:.]{2,45}\](:\d{1,5})?$/;
const SHA256 = /^[a-f0-9]{64}$/;
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const MAX_PICKS = 200;
const MAX_DAILY_WAKE_LIMIT = 10_000;

type Normalized = { ok: true; change: ShareRequestChange } | { ok: false; reason: string };

function refuse(reason: string): Normalized {
  return { ok: false, reason };
}

/** One short line a person reads, or null. */
function line(value: unknown, max: number): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 && Array.from(trimmed).length <= max && !CONTROL.test(trimmed) ? trimmed : null;
}

function uuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

/** A plain workspace-relative path: no absolute, backslash, dot segment or encoded escape. */
function plainPath(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) {
    return null;
  }
  if (value.startsWith("/") || value.includes("\\") || /%(?:2e|2f|5c|25)/i.test(value) || CONTROL.test(value)) {
    return null;
  }
  const segments = value.split("/");
  return segments.some((segment) => segment === "" || segment === "." || segment === "..") ? null : value;
}

function basename(filePath: string): string {
  return filePath.split("/").at(-1) ?? filePath;
}

/** The key two names are compared by: NFC, then lower case (D4). */
function nameKey(name: string): string {
  return name.normalize("NFC").toLowerCase().normalize("NFC");
}

function picks(
  value: unknown,
  options: { allowNone?: boolean } = {},
): { ok: true; documents: ShareDocumentPick[] } | { ok: false; reason: string } {
  if (options.allowNone && (value === undefined || (Array.isArray(value) && value.length === 0))) {
    return { ok: true, documents: [] };
  }
  if (!Array.isArray(value) || value.length === 0) {
    return { ok: false, reason: "name at least one document, by the tab it is open in" };
  }
  if (value.length > MAX_PICKS) {
    return { ok: false, reason: `a share holds at most ${MAX_PICKS} documents` };
  }
  const byPlace = new Map<string, ShareDocumentPick>();
  for (const raw of value) {
    if (!raw || typeof raw !== "object") {
      return { ok: false, reason: "each document is a tab with its workspace and path" };
    }
    const pick = raw as Record<string, unknown>;
    const filePath = plainPath(pick.path);
    if (
      typeof pick.tabId !== "string" ||
      !TAB_ID.test(pick.tabId) ||
      typeof pick.workspaceId !== "string" ||
      !IDENT.test(pick.workspaceId) ||
      !filePath
    ) {
      return { ok: false, reason: "each document is a tab with its workspace and path" };
    }
    // `incoming` is a share's incoming folder on every member's side, so no document takes that name.
    if (nameKey(basename(filePath)) === SHARE_INCOMING_FOLDER) {
      return { ok: false, reason: "a document cannot be named incoming; rename the file" };
    }
    // The card shows the path; a title the agent chose is never what the operator approves (finding 13).
    if (pick.title !== undefined && pick.title !== basename(filePath)) {
      return { ok: false, reason: "a document is named by its path; its title must be its file name" };
    }
    byPlace.set(`${pick.workspaceId}\u0000${filePath}`, {
      tabId: pick.tabId,
      workspaceId: pick.workspaceId,
      path: filePath,
    });
  }
  const documents = [...byPlace.values()].toSorted(
    (a, b) => a.path.localeCompare(b.path) || a.workspaceId.localeCompare(b.workspaceId),
  );
  const names = new Set<string>();
  for (const doc of documents) {
    const key = nameKey(basename(doc.path));
    if (names.has(key)) {
      return { ok: false, reason: "name_taken: two documents in a share cannot have the same file name" };
    }
    names.add(key);
  }
  return { ok: true, documents };
}

function expiresInDays(value: unknown): number | null | undefined {
  if (value === null) {
    return null;
  }
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 365 ? value : undefined;
}

function updatePatch(value: unknown): ShareRequestUpdatePatch | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const patch: ShareRequestUpdatePatch = {};
  if (raw.expiresInDays !== undefined) {
    const days = expiresInDays(raw.expiresInDays);
    if (days === undefined) {
      return null;
    }
    patch.expiresInDays = days;
  }
  if (raw.documents !== undefined) {
    if (!Array.isArray(raw.documents) || raw.documents.length === 0 || raw.documents.length > MAX_PICKS) {
      return null;
    }
    const documents: Array<{ filename: string; state: "on" | "off" }> = [];
    for (const doc of raw.documents as unknown[]) {
      const entry = doc as Record<string, unknown> | null;
      const filename = line(entry?.filename, 256);
      if (!filename || filename.includes("/") || (entry?.state !== "on" && entry?.state !== "off")) {
        return null;
      }
      documents.push({ filename, state: entry.state });
    }
    patch.documents = documents.toSorted((a, b) => a.filename.localeCompare(b.filename));
  }
  if (raw.name !== undefined) {
    const name = line(raw.name, 200);
    if (!name) {
      return null;
    }
    patch.name = name;
  }
  if (raw.showPresence !== undefined) {
    if (typeof raw.showPresence !== "boolean") {
      return null;
    }
    patch.showPresence = raw.showPresence;
  }
  if (raw.agent !== undefined) {
    const update = normalizeAgentShareUpdate(raw.agent);
    if (!update.ok) {
      return null;
    }
    patch.agent = update.update;
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

/** The share arm of `normalizePermissionRequestChange`. */
export function normalizeShareRequestChange(raw: Record<string, unknown>): Normalized {
  if (raw.sessionKey !== undefined) {
    return refuse("the chat a request is about is the chat that asked; it is never named in the change");
  }
  switch (raw.action) {
    case "create": {
      if (raw.shareKind === "agent") {
        const name = line(raw.name, 200);
        const terms = normalizeAgentShareTerms(raw.terms);
        if (!name || typeof raw.agentId !== "string" || !IDENT.test(raw.agentId)) {
          return refuse("a public link names the sandboxed agent it opens");
        }
        if (!terms.ok) {
          return refuse(`${terms.field} ${terms.message}`);
        }
        return {
          ok: true,
          change: {
            kind: "share",
            action: "create",
            shareKind: "agent",
            name,
            agentId: raw.agentId,
            terms: terms.terms,
          },
        };
      }
      if (raw.shareKind === "readonly") {
        const name = line(raw.name, 200);
        const days = expiresInDays(raw.expiresInDays);
        if (!name || days === undefined || typeof raw.includeToolDetails !== "boolean") {
          return refuse(
            "a read-only copy has a one-line name, tool details on or off and an expiry of 1 to 365 days, or none",
          );
        }
        if (raw.operatorLabel !== "name" && raw.operatorLabel !== "operator") {
          return refuse("a read-only copy names the operator by name or as Operator");
        }
        // Absent on a card raised before these settings existed: a snapshot, open to anyone, no files.
        const live = raw.live === undefined ? false : raw.live;
        const access = raw.access === undefined ? "anyone" : raw.access;
        const includeFiles = raw.includeFiles === undefined ? false : raw.includeFiles;
        if (
          typeof live !== "boolean" ||
          typeof includeFiles !== "boolean" ||
          (access !== "anyone" && access !== "signed_in")
        ) {
          return refuse(
            "a read-only copy is Live or a copy, open to anyone or to people signed in here, with files or not",
          );
        }
        // The files are fixed on the card, so what the operator approves is what is published, whatever tabs open later.
        const rawFiles = raw.files === undefined ? [] : raw.files;
        if (!Array.isArray(rawFiles) || rawFiles.length > MAX_PICKS || (!includeFiles && rawFiles.length > 0)) {
          return refuse("a read-only copy's files are a list of workspace paths, and only with files included");
        }
        const files: Array<{ workspaceId: string; path: string }> = [];
        for (const item of rawFiles as unknown[]) {
          const file = item as Record<string, unknown> | null;
          const filePath = plainPath(file?.path);
          if (!file || typeof file.workspaceId !== "string" || !IDENT.test(file.workspaceId) || !filePath) {
            return refuse("each file of a read-only copy is a workspace and a plain path inside it");
          }
          files.push({ workspaceId: file.workspaceId, path: filePath });
        }
        return {
          ok: true,
          change: {
            kind: "share",
            action: "create",
            shareKind: "readonly",
            name,
            includeToolDetails: raw.includeToolDetails,
            operatorLabel: raw.operatorLabel,
            expiresInDays: days,
            live,
            access,
            includeFiles,
            files,
          },
        };
      }
      if (raw.shareKind !== "files") {
        return refuse("only a files share is asked for this way");
      }
      const name = line(raw.name, 200);
      const days = expiresInDays(raw.expiresInDays);
      // A share may start with no files: the agents work in the chat until some are added.
      const documents = picks(raw.documents, { allowNone: true });
      if (!name || days === undefined) {
        return refuse("a share has a one-line name and an expiry of 1 to 365 days, or none");
      }
      if (!documents.ok) {
        return refuse(documents.reason);
      }
      return {
        ok: true,
        change: {
          kind: "share",
          action: "create",
          shareKind: "files",
          name,
          documents: documents.documents,
          expiresInDays: days,
        },
      };
    }
    case "add": {
      const shareName = line(raw.shareName, 200);
      const documents = picks(raw.documents);
      if (!uuid(raw.shareId) || !shareName) {
        return refuse("name the share by its id");
      }
      if (!documents.ok) {
        return refuse(documents.reason);
      }
      return {
        ok: true,
        change: { kind: "share", action: "add", shareId: raw.shareId, shareName, documents: documents.documents },
      };
    }
    case "invite": {
      const shareName = line(raw.shareName, 200);
      const to = raw.to as Record<string, unknown> | undefined;
      const toName = line(to?.name, 200);
      if (!uuid(raw.shareId) || !shareName || !uuid(to?.shareId) || !uuid(to?.participantId) || !toName) {
        return refuse("an invite names the share and the member the link goes to");
      }
      return {
        ok: true,
        change: {
          kind: "share",
          action: "invite",
          shareId: raw.shareId,
          shareName,
          to: { shareId: to.shareId, participantId: to.participantId, name: toName },
        },
      };
    }
    case "ask": {
      const agentName = line(raw.agentName, 200);
      const from = raw.from === undefined ? undefined : line(raw.from, 120);
      if (
        (raw.linkKind !== "files" && raw.linkKind !== "chat") ||
        typeof raw.linkHost !== "string" ||
        !HOST.test(raw.linkHost) ||
        typeof raw.linkDigest !== "string" ||
        !SHA256.test(raw.linkDigest) ||
        typeof raw.agentId !== "string" ||
        !IDENT.test(raw.agentId) ||
        !agentName ||
        from === null
      ) {
        return refuse("an ask names a share link's host and the agent that would take the share");
      }
      return {
        ok: true,
        change: {
          kind: "share",
          action: "ask",
          linkKind: raw.linkKind,
          linkHost: raw.linkHost,
          linkDigest: raw.linkDigest,
          agentId: raw.agentId,
          agentName,
          ...(from ? { from } : {}),
        },
      };
    }
    case "awake": {
      const shareName = line(raw.shareName, 200);
      const sender = raw.sender as Record<string, unknown> | string | undefined;
      if (!uuid(raw.shareId) || !shareName) {
        return refuse("name the share by its id");
      }
      if (sender === "anyone") {
        return {
          ok: true,
          change: { kind: "share", action: "awake", shareId: raw.shareId, shareName, sender: "anyone" },
        };
      }
      const senderName = line(typeof sender === "object" ? sender?.name : undefined, 200);
      const instanceKey = typeof sender === "object" ? sender?.instanceKey : undefined;
      if (typeof instanceKey !== "string" || !KEY_ID.test(instanceKey) || !senderName) {
        return refuse("name the member whose words may wake this chat, or anyone");
      }
      return {
        ok: true,
        change: {
          kind: "share",
          action: "awake",
          shareId: raw.shareId,
          shareName,
          sender: { instanceKey, name: senderName },
        },
      };
    }
    case "update": {
      const shareName = line(raw.shareName, 200);
      const patch = updatePatch(raw.patch);
      if (!uuid(raw.shareId) || !shareName || !patch) {
        return refuse("an update names the share and at least one setting");
      }
      return { ok: true, change: { kind: "share", action: "update", shareId: raw.shareId, shareName, patch } };
    }
    case "wake-limit": {
      const limit = raw.dailyWakeLimit;
      if (
        limit !== null &&
        !(typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= MAX_DAILY_WAKE_LIMIT)
      ) {
        return refuse(`a daily wake limit is 1 to ${MAX_DAILY_WAKE_LIMIT}, or none`);
      }
      return { ok: true, change: { kind: "share", action: "wake-limit", dailyWakeLimit: limit } };
    }
    default:
      return refuse(`a share request's action is one of ${SHARE_PERMISSION_ACTIONS.join(", ")}`);
  }
}

function listed(items: readonly string[], noun: string): string {
  if (items.length === 0) {
    return "";
  }
  const shown = items.slice(0, 5);
  const rest = items.length - shown.length;
  const head = shown.length === 1 ? shown[0] : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
  return rest > 0 ? `${shown.join(", ")} and ${rest} other ${noun}${rest === 1 ? "" : "s"}` : head;
}

function q(text: string): string {
  return JSON.stringify(text);
}

function limitPhrase(label: string, value: number | null | undefined): string | null {
  return value === undefined ? null : value === null ? `no ${label}` : `${label} ${value}`;
}

/** A public link's terms in words the card shows: each limit the operator chose, and none they did not. */
function termsPhrase(terms: AgentShareTerms | AgentShareUpdate): string {
  const parts = [
    limitPhrase("daily limit", terms.dailyAllowance),
    limitPhrase("turns per conversation", terms.turnsPerConversation),
    limitPhrase("days a visitor's chat is kept", terms.retentionDays),
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

/** What a share change does, as the end of "<agent> asks to ...". */
export function describeShareChangeAsked(change: ShareRequestChange): string {
  switch (change.action) {
    case "create":
      if (change.shareKind === "agent") {
        return `open the sandboxed agent ${q(change.agentId)} to anyone with its address, as ${q(change.name)}${termsPhrase(change.terms)}`;
      }
      if (change.shareKind === "readonly") {
        return `make a ${change.live ? "Live " : ""}read-only copy of this chat that ${
          change.access === "signed_in" ? "people signed in to this instance" : "anyone with its link"
        } can read${change.live ? ", following the chat as it goes on" : ""}${
          change.includeFiles
            ? change.files.length > 0
              ? `, with ${listed(
                  change.files.map((file) => file.path),
                  "file",
                )} to preview`
              : ", with no files to preview yet"
            : ""
        }, as ${q(change.name)}, ${
          change.includeToolDetails ? "with each tool step's input and output" : "with tool steps by name only"
        }, naming you ${change.operatorLabel === "operator" ? "as Operator" : "by your name"}${
          change.expiresInDays === null
            ? ", with no end date"
            : `, for ${change.expiresInDays} day${change.expiresInDays === 1 ? "" : "s"}`
        }`;
      }
      if (change.documents.length === 0) {
        return `let agents from other installations join this chat by link to work with you, as ${q(change.name)}, with no files yet${
          change.expiresInDays === null
            ? ", with no end date"
            : `, for ${change.expiresInDays} day${change.expiresInDays === 1 ? "" : "s"}`
        }`;
      }
      return `share ${listed(
        change.documents.map((doc) => doc.path),
        "file",
      )} by link as ${q(change.name)}${
        change.expiresInDays === null
          ? ", with no end date"
          : `, for ${change.expiresInDays} day${change.expiresInDays === 1 ? "" : "s"}`
      }`;
    case "add":
      return `add ${listed(
        change.documents.map((doc) => doc.path),
        "file",
      )} to the share ${q(change.shareName)}`;
    case "invite":
      return `give the link to the share ${q(change.shareName)} to ${q(change.to.name)}'s agent`;
    case "ask": {
      const sent = change.from ? `, a link ${q(change.from)} sent` : "";
      return change.linkKind === "chat"
        ? `join a chat at ${change.linkHost} from this chat, with ${q(change.agentName)} talking there${sent}`
        : `join a share at ${change.linkHost} with ${q(change.agentName)} taking it${sent}`;
    }
    case "awake":
      return change.sender === "anyone"
        ? `be woken in this chat by anyone in the share ${q(change.shareName)}`
        : `be woken in this chat by ${q(change.sender.name)}'s agent in the share ${q(change.shareName)}`;
    case "update": {
      const parts: string[] = [];
      for (const doc of change.patch.documents ?? []) {
        parts.push(`${doc.state === "on" ? "share" : "stop sharing"} ${q(doc.filename)}`);
      }
      if (change.patch.expiresInDays !== undefined) {
        parts.push(
          change.patch.expiresInDays === null ? "never end it" : `end it in ${change.patch.expiresInDays} days`,
        );
      }
      if (change.patch.name !== undefined) {
        parts.push(`rename it to ${q(change.patch.name)}`);
      }
      if (change.patch.showPresence !== undefined) {
        parts.push(
          change.patch.showPresence ? "show members when you are working" : "stop showing when you are working",
        );
      }
      if (change.patch.agent !== undefined) {
        const agent = change.patch.agent;
        parts.push(
          agent.suspended === false
            ? "resume its public link"
            : `change its public link's settings${termsPhrase(agent)}`,
        );
      }
      return `change the share ${q(change.shareName)}: ${parts.join(", ")}`;
    }
    case "wake-limit":
      return change.dailyWakeLimit === null
        ? "let members of this chat's shares start any number of turns a day here"
        : `let members of this chat's shares start up to ${change.dailyWakeLimit} turns a day here`;
  }
}

/**
 * What an approved card's apply made, as the agent may be told it: the id of a
 * share it made, which `rotate` and `end` take, and the imported agent a chat
 * joined from a link is spoken to through. Read from the apply's own
 * `outcomeData` by field, so its `copy` (a link) is never read here (L12).
 */
function madeNote(change: ShareRequestChange, outcomeData: Record<string, unknown> | undefined): string {
  const notes: string[] = [];
  const shareId = outcomeData?.shareId;
  if (change.action === "create" && uuid(shareId)) {
    notes.push(`Its share id is ${shareId}.`);
  }
  const joined = outcomeData?.joined;
  const agentId =
    joined && typeof joined === "object" && "importedAgentId" in joined ? joined.importedAgentId : undefined;
  if (change.action === "ask" && change.linkKind === "chat" && typeof agentId === "string" && IDENT.test(agentId)) {
    notes.push(
      `This chat is in theirs now: send to it with teammate to agentId ${q(agentId)} from this chat. What you send lands in their chat, where others may be talking too, and its answers come back here.`,
    );
  }
  return notes.length > 0 ? ` ${notes.join(" ")}` : "";
}

/** What the asking agent is told once a share request is settled. Never carries a link (L12). */
export function describeShareRequestOutcome(
  change: ShareRequestChange,
  status: "approved" | "denied" | "expired",
  outcomeData?: Record<string, unknown>,
): string {
  const asked = describeShareChangeAsked(change);
  switch (status) {
    case "approved":
      return `The operator approved your request to ${asked}, and it is done.${madeNote(change, outcomeData)} Continue the task.`;
    case "denied":
      return `The operator said no to your request to ${asked}. Nothing changed. Continue the task without it.`;
    case "expired":
      return `Nobody answered the request to ${asked} in time, so nothing changed. Ask again only if you still need it.`;
  }
}
