/**
 * `session_index.*` runtime methods: the chat sidebar (list / get / search /
 * counts), pin and archive state, project assignment, read state, the
 * current wide preview, the stats and usage probes the dashboard reads, and
 * two operator maintenance verbs (reindex, which the gateway rebuilds from
 * the session store in pages, and reconcile against a fresh liveKeys set).
 * The legacy delete / purge verbs refuse and point at the typed Trash. Every handler is a thin wrapper over
 * `chat-catalog/session-index.ts`; the only side effect outside it is the
 * session-index domain event for SSE clients.
 *
 * Moved from the plugin in plugin-migration chunk 09; the bodies are the
 * plugin's, and the methods keep their WRITE scope (`method-scopes.ts`).
 */
import { agentNameFrom } from "../../agents/agent-name.js";
import { listAgentIds } from "../../agents/agent-scope.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import {
  MICRO_COLUMNS,
  sessionIndexCount,
  sessionIndexCountsByKeys,
  sessionIndexGet,
  sessionIndexList,
  sessionIndexMarkAllRead,
  sessionIndexMarkRead,
  sessionIndexReconcile,
  sessionIndexRestore,
  sessionIndexSearch,
  sessionIndexSetArchived,
  sessionIndexSetArchivedMany,
  sessionIndexSetPinned,
  sessionIndexStats,
  sessionIndexUsage,
  type SessionIndexRow,
} from "../../chat-catalog/session-index.js";
import { readSessionTeam, readSessionTeamTree } from "../../chat-catalog/session-team.js";
import { loadConfig } from "../../config/config.js";
import { getSessionEntryStrict } from "../../config/sessions/store.js";
import { readAgentCardNames } from "../../flowdown/runtime/agent-card-names.js";
import {
  emitSessionIndexRead,
  emitSessionIndexReadScope,
  emitSessionIndexUpdated,
} from "../../infra/domain-events/publishers.js";
import { TimeoutError, withTimeout } from "../../infra/timeout.js";
import { emptySessionContextUsage, getSessionContextUsage } from "../../sessions/context-usage.js";
import { stripRuntimeLatenessBanner } from "../../sessions/lateness-banner-strip.js";
import {
  hasModelWalkErrorText,
  redactScheduledTaskFailureTextForNonOwner,
} from "../../sessions/owner-failure-redaction.js";
import { isWellFormedSessionKey, normalizeSessionKey } from "../../sessions/session-key-utils.js";
import { CHAT_KINDS, type ChatKind } from "../../sessions/session-kind.js";
import {
  assignInitialSessionProject,
  changeSessionProject,
  changeSessionProjects,
} from "../../sessions/session-project-change.js";
import { refreshAuthoritativeSessionTitleCache } from "../../sessions/session-title-authority.js";
import { chatPictureFields } from "../../sidebar/chat-picture-fields.js";
import { readStoredChatPicture } from "../../sidebar/chat-picture.js";
import {
  ensurePrimaryOwnerAdoptedForClient,
  getOperatorLastAt,
  resolveSidebarOperatorId,
} from "../../sidebar/operator-participation.js";
import { restoreTrashedChatLabels } from "../../trash/chat-trash-label.js";
import { CHAT_TRASH_TYPE, trashChatFinalizeAlreadyAbsentTree, trashChatSubtreeKeys } from "../../trash/chat-trash.js";
import { getTrashItem } from "../../trash/store.js";
import { chatDisplayFacts } from "../chat-display-facts.js";
import { harnessOfChat, loadHarnessChatEntries, withChatHarness } from "../chat-harness.js";
import { isOwnerVisibilityClient } from "../owner-failure-visibility.js";
import { startSessionIndexRebuild } from "../session-index-rebuild.js";
import { withholdsSessionTarget } from "../session-target-access.js";
import { loadSessionEntriesForKeys, loadSessionGroup, readChatDescriptions } from "../session-utils.js";
import { loadSessionEntry } from "../session-utils.lookup.js";
import { isInternalGatewayRuntimeCaller, isOwnerOperatorCaller } from "./agent-config-writer.js";
import { readSessionKeyParam } from "./session-key-param.js";
import type { GatewayRequestHandlers } from "./types.js";

// one-line preview and keeps the per-row payload small.
const LAST_TEXT_PREVIEW_CHARS = 75;
const MAX_EXACT_SESSION_KEYS = 500;
const MAX_LIST_QUERY_CHARS = 200;
/** How long `session_index.reindex` waits for the rebuild before answering with progress. */
const REINDEX_RESPONSE_WAIT_MS = 20_000;
function toWireSessionRow(row: SessionIndexRow) {
  const { firstText: _firstText, ...rest } = row;
  if (typeof rest.lastText === "string") {
    rest.lastText = stripRuntimeLatenessBanner(rest.lastText);
    if (rest.lastText.length > LAST_TEXT_PREVIEW_CHARS) {
      rest.lastText = `${rest.lastText.slice(0, LAST_TEXT_PREVIEW_CHARS).trimEnd()}…`;
    }
  }
  return rest;
}

function stripSessionIndexRowLatenessBanners(row: SessionIndexRow): SessionIndexRow {
  const nextLast = typeof row.lastText === "string" ? stripRuntimeLatenessBanner(row.lastText) : row.lastText;
  const nextFirst = typeof row.firstText === "string" ? stripRuntimeLatenessBanner(row.firstText) : row.firstText;
  if (nextLast === row.lastText && nextFirst === row.firstText) {
    return row;
  }
  return { ...row, lastText: nextLast, firstText: nextFirst };
}

function redactSessionIndexRowForNonOwner<T extends { lastText?: unknown; firstText?: unknown }>(row: T): T {
  const hasLast = typeof row.lastText === "string" && hasModelWalkErrorText(row.lastText);
  const hasFirst = typeof row.firstText === "string" && hasModelWalkErrorText(row.firstText);
  if (!hasLast && !hasFirst) {
    return row;
  }
  return {
    ...row,
    ...(hasLast ? { lastText: redactScheduledTaskFailureTextForNonOwner(row.lastText as string) } : {}),
    ...(hasFirst ? { firstText: redactScheduledTaskFailureTextForNonOwner(row.firstText as string) } : {}),
  };
}

function redactTeamRowForNonOwner<T extends { firstText: string | null }>(row: T): T {
  if (typeof row.firstText !== "string" || !hasModelWalkErrorText(row.firstText)) {
    return row;
  }
  return { ...row, firstText: redactScheduledTaskFailureTextForNonOwner(row.firstText) };
}

function rowMatchesVisibleSearchForNonOwner(row: SessionIndexRow, query: string): boolean {
  const hasHiddenLast = typeof row.lastText === "string" && hasModelWalkErrorText(row.lastText);
  const hasHiddenFirst = typeof row.firstText === "string" && hasModelWalkErrorText(row.firstText);
  if (!hasHiddenLast && !hasHiddenFirst) {
    return true;
  }
  const needle = query.toLowerCase();
  const visible = redactSessionIndexRowForNonOwner(row);
  const fields = [visible.title, visible.firstText, visible.lastText];
  return fields.some((field) => typeof field === "string" && field.toLowerCase().includes(needle));
}

function stripContextModelProfileSuffix(value: string): string {
  const bare = splitTrailingAuthProfile(value).model.trim();
  if (!bare.includes("@")) {
    return bare;
  }
  let cursor = bare.startsWith("@") ? 1 : 0;
  while (cursor < bare.length) {
    const at = bare.indexOf("@", cursor);
    if (at <= 0 || at >= bare.length - 1) {
      break;
    }
    if (bare[at - 1] === "/") {
      const nextSlash = bare.indexOf("/", at + 1);
      if (nextSlash > at + 1 && !bare.slice(at + 1, nextSlash).includes(":")) {
        cursor = nextSlash + 1;
        continue;
      }
    }
    if (/^\d{8}(?:@|$)/.test(bare.slice(at + 1))) {
      cursor = at + 9;
      continue;
    }
    const before = bare.slice(0, at).trim();
    if (before && !before.endsWith("/")) {
      return before;
    }
    break;
  }
  return bare;
}

function stripContextModelProfile(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.includes("@")) {
    return trimmed;
  }
  const parsed = splitTrailingThinkingLevel(trimmed);
  const bracket = parsed.ref !== trimmed ? trimmed.slice(parsed.ref.length).trim() : "";
  if (
    bracket.slice(1, -1).trim().length > 0 &&
    parsed.invalidThinking === undefined &&
    parsed.invalidHarness === undefined
  ) {
    const strippedBase = stripContextModelProfileSuffix(parsed.ref);
    if (strippedBase !== parsed.ref) {
      return `${strippedBase}${bracket}`;
    }
  }
  return stripContextModelProfileSuffix(trimmed);
}

/**
 * The index row alone does not say whether the chat still exists.
 *
 * `trash.move` writes the typed Trash record and leaves the catalogue row in
 * place -- `ensureIndexedChat` even clears `deletedAt`, because that column is
 * the older soft-delete and not the typed Trash. So a chat that `trash.list`
 * reports as trashed reads back here as `deletedAt: null, isArchived: false`,
 * and the int-7 probe of mai watched exactly that for all five of its chats
 * (`.local/next-stage/mai-probe-int7.md`, abnormality 3): a cleanup verifier
 * reading this method would report that nothing had been trashed.
 *
 * So the answer carries the Trash record's own verdict beside the row, and the
 * index's stored fields are untouched: `trashed` is whether a typed Trash
 * record names this chat, `trashedAt` is when it was moved. `deletedAt` keeps
 * its existing meaning, so a reader that already understands it is unaffected.
 */
function withChatTrashState(row: SessionIndexRow): SessionIndexRow & { trashed: boolean; trashedAt: string | null } {
  const trashed = getTrashItem(CHAT_TRASH_TYPE, row.sessionKey);
  return { ...row, trashed: trashed !== null, trashedAt: trashed?.deletedAt ?? null };
}

/**
 * The REQUEST, never one field of it.
 *
 * `readSessionKey` used to take the value; since the alias reader it takes the
 * whole params object and looks up both names itself. One handler kept the old
 * shape (`readSessionKey(p.sessionKey)`), and because the parameter was
 * `unknown` nothing said so: the reader saw a string where it expects an
 * object, read no name at all, and `session_index.context_usage` answered
 * "sessionKey is required" to every call that supplied one. Narrowing the
 * parameter is what makes that a compile error -- a handler's `params` is
 * `any` and still passes, while `p.sessionKey` is `unknown` and does not.
 */
type SessionKeyRequestParams = Record<string, unknown> | null | undefined;

/**
 * Every session key that reaches these methods is folded through the one
 * canonical `normalizeSessionKey`, exactly as `sessions.patch`,
 * `sessions.create` and `chat.send` fold before they touch the gateway session
 * store. `session_index` rows are keyed by `sessionKey` as a SQLite primary
 * key, so an unfolded mixed-case key did not miss the row -- it INSERTed a
 * second, empty one (0.3.196 shakedown, finding N7). Returns "" for a missing
 * or blank key so the existing required-parameter refusals are unchanged.
 */
function readSessionKey(params: SessionKeyRequestParams): string {
  const value = readSessionKeyParam(params, "sessionKey");
  if (typeof value !== "string") {
    return "";
  }
  const folded = normalizeSessionKey(value);
  // A key with an empty segment does not address a row; it CREATES one
  // (0.3.197 shakedown N7). Refused here rather than at the store, so every
  // `session_index.*` verb answers the same way.
  return isWellFormedSessionKey(folded) ? folded : "";
}

/**
 * The one refusal for a session key this method cannot use.
 *
 * Missing stays byte-identical to what callers already parse; a key that was
 * supplied but malformed says so instead, and names the field and the shape, so
 * "you sent nothing" and "you sent something that is not a session key" are not
 * the same answer.
 */
function refuseSessionKey(
  respond: (ok: boolean, payload?: unknown) => void,
  params: SessionKeyRequestParams,
  missingError = "missing sessionKey",
): void {
  const value = readSessionKeyParam(params, "sessionKey");
  const supplied = typeof value === "string" ? value.trim() : "";
  if (supplied) {
    respond(false, {
      error: "invalid_request",
      message:
        `sessionKey ${JSON.stringify(supplied)} is not a session key: every segment must be non-empty ` +
        `(for example agent:<agentId>:<kind>:<id>).`,
    });
    return;
  }
  respond(false, { error: missingError, message: "sessionKey is required." });
}

/**
 * Is this row a catalogue ghost -- a chat that never existed and has nothing
 * linked to it?
 *
 * Both halves are proven here, from the runtime's own authorities, never from
 * the caller:
 *
 *   - no session behind the key: the row carries the column-default blank
 *     `sessionId`, so nothing ever bound a generation into it. The strong
 *     re-proof (the runtime session store, the captured generations) belongs to
 *     `trashChatFinalizeAlreadyAbsentTree`, which does it again inside the
 *     transaction that removes the row;
 *   - no linked children: the authoritative session group -- the same loader
 *     `trash.move` uses to refuse an incomplete tree -- names this key and
 *     nothing else. A parent or a child in that group means the row belongs to a
 *     tree, and a tree is moved, not deleted.
 *
 * Fails closed on every uncertainty: a probe that throws is not a proof.
 */
type GhostChatRowProof = { ok: true } | { ok: false; reason: string };

function proveGhostChatRow(sessionKey: string): GhostChatRowProof {
  let row: SessionIndexRow | null;
  try {
    row = sessionIndexGet(sessionKey);
  } catch {
    return { ok: false, reason: "catalogue_probe_failed" };
  }
  if (!row) {
    return { ok: false, reason: "no_row" };
  }
  if (row.sessionId?.trim()) {
    return { ok: false, reason: "generation_bound" };
  }
  let members: Array<{ key: string; sessionId?: string }>;
  try {
    // A linked chat in the Trash still exists, so it still refuses the proof.
    members = loadSessionGroup(sessionKey, { includeTrashed: true })?.members ?? [];
  } catch {
    return { ok: false, reason: "session_group_probe_failed" };
  }
  const linked = members.filter((member) => member.key.trim() !== sessionKey);
  if (linked.length > 0) {
    return { ok: false, reason: `linked_chats:${linked.length}` };
  }
  if (members.some((member) => member.sessionId?.trim())) {
    return { ok: false, reason: "runtime_session_present" };
  }
  return { ok: true };
}

function readSessionKeysParam(params: unknown): string[] {
  const value = params && typeof params === "object" ? (params as Record<string, unknown>).sessionKeys : undefined;
  return Array.isArray(value)
    ? value.filter((key): key is string => typeof key === "string").map((key) => normalizeSessionKey(key))
    : [];
}

function readExactSessionKeys(params: unknown): string[] {
  return [...new Set(readSessionKeysParam(params).filter(Boolean))];
}

/** How many offending entries a bulk refusal names before it stops listing. */
const MAX_NAMED_BAD_ENTRIES = 10;

type BadSessionKeyEntry = { index: number; value: unknown };

/** The caller's own spelling, quoted, for a message a person reads in a toast. */
function renderBadEntry(entry: BadSessionKeyEntry): string {
  const value = typeof entry.value === "string" ? entry.value.trim() : entry.value;
  return `[${entry.index}] ${JSON.stringify(value) ?? String(value)}`;
}

/**
 * Every entry of a batch this verb cannot use, WITH ITS POSITION.
 *
 * A bulk verb refuses the whole call rather than silently doing part of it:
 * dropping an entry would report success for a session the caller named. The
 * 0.3.198 shakedown found the other half of that -- the refusal said only
 * "sessionKeys contains 1 entry that is not a session key", so a caller with a
 * batch of two hundred was told a key was wrong and not which one. The UI puts
 * this message straight into a toast.
 *
 * A non-string or blank entry counts too. Both used to be filtered out before
 * the check and before the reader, so a batch carrying one had it silently
 * dropped and the rest applied under an `ok:true`.
 */
function badSessionKeyEntries(params: unknown): BadSessionKeyEntry[] {
  const value = params && typeof params === "object" ? (params as Record<string, unknown>).sessionKeys : undefined;
  if (!Array.isArray(value)) {
    return [];
  }
  const bad: BadSessionKeyEntry[] = [];
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== "string" || !entry.trim() || !isWellFormedSessionKey(entry)) {
      bad.push({ index, value: entry });
    }
  }
  return bad;
}

/** The one refusal for a batch carrying entries this verb cannot address. */
function refuseBadSessionKeys(respond: (ok: boolean, payload?: unknown) => void, bad: BadSessionKeyEntry[]): void {
  const named = bad.slice(0, MAX_NAMED_BAD_ENTRIES).map(renderBadEntry).join(", ");
  const remainder = bad.length - MAX_NAMED_BAD_ENTRIES;
  const more = remainder > 0 ? `, and ${remainder} more` : "";
  respond(false, {
    error: "invalid_request",
    // Kept as the caller's own strings: this field is what clients parse.
    sessionKeys: bad
      .filter((entry): entry is { index: number; value: string } => typeof entry.value === "string")
      .map((entry) => entry.value.trim())
      .filter(Boolean),
    entries: bad,
    message:
      `sessionKeys contains ${bad.length} entr${bad.length === 1 ? "y" : "ies"} that ` +
      `${bad.length === 1 ? "is" : "are"} not a session key: ${named}${more}. ` +
      `Every segment must be non-empty (for example agent:<agentId>:<kind>:<id>).`,
  });
}

export const sessionIndexHandlers: GatewayRequestHandlers = {
  // --- Pinned sessions (via session index) ---

  "session_index.pin": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalGatewayRuntimeCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may pin sessions." });
      return;
    }
    const { label } = (params ?? {}) as { label?: string };
    const sessionKey = readSessionKey(params);
    if (!sessionKey) {
      refuseSessionKey(respond, params);
      return;
    }
    try {
      sessionIndexSetPinned(sessionKey, true, label);
      emitSessionIndexUpdated(sessionKey, { action: "pin" });
      respond(true, { ok: true });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to pin session" });
    }
  },

  "session_index.unpin": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalGatewayRuntimeCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may unpin sessions." });
      return;
    }
    const sessionKey = readSessionKey(params);
    if (!sessionKey) {
      refuseSessionKey(respond, params);
      return;
    }
    try {
      sessionIndexSetPinned(sessionKey, false);
      emitSessionIndexUpdated(sessionKey, { action: "unpin" });
      respond(true, { ok: true });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to unpin session" });
    }
  },

  "session_index.archive": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalGatewayRuntimeCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may archive sessions." });
      return;
    }
    const sessionKey = readSessionKey(params);
    if (!sessionKey) {
      refuseSessionKey(respond, params);
      return;
    }
    try {
      sessionIndexSetArchived(sessionKey, true);
      emitSessionIndexUpdated(sessionKey, { action: "archive", isArchived: true });
      respond(true, { ok: true });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to archive session" });
    }
  },

  "session_index.archiveMany": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalGatewayRuntimeCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may archive sessions." });
      return;
    }
    const sessionKeys = readExactSessionKeys(params);
    // Before the emptiness check: a batch of nothing BUT bad entries is not an
    // empty batch, and "sessionKeys is required" would be the wrong answer to
    // it. A missing or empty array still reads as empty, because a non-array
    // yields no bad entries.
    const bad = badSessionKeyEntries(params);
    if (bad.length > 0) {
      refuseBadSessionKeys(respond, bad);
      return;
    }
    if (sessionKeys.length === 0) {
      respond(false, { error: "session_keys_required", message: "sessionKeys is required and must not be empty." });
      return;
    }
    if (sessionKeys.length > MAX_EXACT_SESSION_KEYS) {
      respond(false, {
        error: "too_many_session_keys",
        max: MAX_EXACT_SESSION_KEYS,
        message: `At most ${MAX_EXACT_SESSION_KEYS} session keys can be given at once.`,
      });
      return;
    }
    try {
      const archivedKeys = sessionIndexSetArchivedMany(sessionKeys, true);
      emitSessionIndexUpdated("*", {
        action: "archive_bulk",
        isArchived: true,
        sessionKeys: archivedKeys,
      });
      respond(true, { ok: true, sessionKeys: archivedKeys });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to archive sessions" });
    }
  },

  "session_index.unarchive": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalGatewayRuntimeCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may unarchive sessions." });
      return;
    }
    const sessionKey = readSessionKey(params);
    if (!sessionKey) {
      refuseSessionKey(respond, params);
      return;
    }
    try {
      sessionIndexSetArchived(sessionKey, false);
      emitSessionIndexUpdated(sessionKey, { action: "unarchive", isArchived: false });
      respond(true, { ok: true });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to unarchive session" });
    }
  },

  "session_index.setProject": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalGatewayRuntimeCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may change session projects." });
      return;
    }
    const sessionKey = readSessionKey(params);
    const projectId = typeof params?.projectId === "string" ? params.projectId.trim() : "";
    if (!sessionKey) {
      refuseSessionKey(respond, params, "session_key_required");
      return;
    }
    if (!projectId) {
      respond(false, { error: "project_id_required", message: "projectId is required." });
      return;
    }
    try {
      await changeSessionProject(sessionKey, projectId);
      respond(true, { ok: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      respond(false, { error: message, message });
    }
  },

  "session_index.setProjects": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalGatewayRuntimeCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may change session projects." });
      return;
    }
    const sessionKeys = readExactSessionKeys(params);
    const projectId = typeof params?.projectId === "string" ? params.projectId.trim() : "";
    // See archiveMany: the bad-entry check goes first for the same reason.
    const bad = badSessionKeyEntries(params);
    if (bad.length > 0) {
      refuseBadSessionKeys(respond, bad);
      return;
    }
    if (sessionKeys.length === 0) {
      respond(false, { error: "session_keys_required", message: "sessionKeys is required and must not be empty." });
      return;
    }
    if (sessionKeys.length > MAX_EXACT_SESSION_KEYS) {
      respond(false, {
        error: "too_many_session_keys",
        max: MAX_EXACT_SESSION_KEYS,
        message: `At most ${MAX_EXACT_SESSION_KEYS} session keys can be given at once.`,
      });
      return;
    }
    if (!projectId) {
      respond(false, { error: "project_id_required", message: "projectId is required." });
      return;
    }
    try {
      const changes = await changeSessionProjects(sessionKeys, projectId);
      respond(true, {
        ok: true,
        changed: changes.length,
        sessionKeys: changes.map((change) => change.sessionKey),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      respond(false, { error: message, message });
    }
  },

  "session_index.assignInitial": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalGatewayRuntimeCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may assign session projects." });
      return;
    }
    const sessionKey = readSessionKey(params);
    const projectId = typeof params?.projectId === "string" ? params.projectId.trim() : "";
    if (!sessionKey) {
      refuseSessionKey(respond, params, "session_key_required");
      return;
    }
    if (!projectId) {
      respond(false, { error: "project_id_required", message: "projectId is required." });
      return;
    }
    try {
      const assignment = await assignInitialSessionProject(sessionKey, projectId);
      respond(true, { ok: true, assignment });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      respond(false, { error: message, message });
    }
  },

  // --- Session index: delete (soft-delete) ---

  "session_index.delete": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalGatewayRuntimeCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may delete session entries." });
      return;
    }
    const sessionKey = readSessionKey(params);
    if (!sessionKey) {
      refuseSessionKey(respond, params);
      return;
    }
    // A catalogue row that never became a session. `session_index.assignInitial`
    // writes one on the first project assignment -- `sessionId` is the column
    // default `''` -- and if no turn ever runs under that key, nothing binds a
    // generation into it. The 0.3.206 integration-2 probe left exactly one
    // (finding 4): `trash.move` answered `{moved:false, alreadyAbsent:true}`
    // without removing anything, this verb refused, `session_index.purge`
    // refused, and `trash.purge` refused for want of a verified move. The row
    // was inert and undeletable through any single verb.
    //
    // It is deletable here because both facts a delete needs can be proven
    // server-side rather than taken from the caller: no session behind the key,
    // and no chat linked to it. The redirect below stands for everything else.
    const ghost = proveGhostChatRow(sessionKey);
    if (ghost.ok) {
      try {
        // The same verified removal `trash.cleanupAbsent` performs, on a tree of
        // one. It re-probes the runtime store and the captured generations
        // before and inside its transaction, so the absence this handler read a
        // moment ago is proven again at the moment the row goes.
        const removed = trashChatFinalizeAlreadyAbsentTree(sessionKey, [{ key: sessionKey }], [sessionKey]);
        if (removed.length > 0) {
          emitSessionIndexUpdated("*", {
            action: "trash_bulk",
            trashType: CHAT_TRASH_TYPE,
            sessionKeys: removed,
            searchDeleteSessionKeys: removed,
          });
        }
        respond(true, { ok: true, removed: removed.length > 0, sessionKeys: removed });
        return;
      } catch (error) {
        // The proof did not hold at removal time. Say which check refused
        // rather than sending the caller to a verb that will refuse too.
        const message = error instanceof Error ? error.message : String(error);
        respond(false, { error: message, message });
        return;
      }
    }
    respond(false, {
      error: "verified_trash_move_required",
      // The old sentence named the next call and not its shape, so the 0.3.198
      // shakedown followed it into `unsupported_trash_type` and then into
      // `trash_chat_session_id_missing`, and left the chat behind. A guard rail
      // that redirects has to say what the redirect takes.
      message:
        // The verb removes one thing on its own authority -- a catalogue row
        // with no session behind it and nothing linked to it (`reason` names
        // which of the two failed here) -- and redirects everything else, which
        // is still every real chat.
        `session_index.delete removes only a catalogue row with no session and no linked chats (${ghost.reason}); ` +
        "it cannot prove a chat tree. " +
        'Use trash.move with the complete gateway session group: {type:"chat", key: <sessionKey>, ' +
        "items: [{key, parentKey, parentRelation, sessionId}, ...]} from session_group.get. " +
        'For a single chat with no children, {type:"chat", key, sessionId} is enough. ' +
        // The two verb families name the same string differently (0.3.201
        // shakedown, N10). Each now accepts the other's spelling, and the
        // redirect says so, so a caller copying this sentence is not sent
        // looking for a second parameter name it does not have.
        "trash.* names it `key` and session_index.* names it `sessionKey`; both verbs accept either. " +
        "The agent surface is oc_sessions_delete, which stabilises the tree for you.",
    });
  },

  "session_index.restore": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalGatewayRuntimeCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may restore sessions." });
      return;
    }
    const sessionKey = readSessionKey(params);
    if (!sessionKey) {
      refuseSessionKey(respond, params);
      return;
    }
    try {
      const trashedKeys = trashChatSubtreeKeys(sessionKey);
      const restored = sessionIndexRestore(sessionKey);
      if (restored) {
        await restoreTrashedChatLabels(trashedKeys);
        const indexed = sessionIndexGet(sessionKey);
        await refreshAuthoritativeSessionTitleCache(sessionKey, indexed?.agentId);
      }
      if (restored) {
        emitSessionIndexUpdated(sessionKey, { action: "restore", trashType: CHAT_TRASH_TYPE });
      }
      respond(true, { ok: true, restored });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to restore session" });
    }
  },

  "session_index.purge": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalGatewayRuntimeCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may purge sessions." });
      return;
    }
    const sessionKey = readSessionKey(params);
    if (!sessionKey) {
      refuseSessionKey(respond, params);
      return;
    }
    respond(false, {
      error: "verified_trash_purge_required",
      message:
        "Permanent deletion must verify the gateway session, transcript files and linked chats before calling trash.purge.",
    });
  },

  "session_index.markRead": async ({ params, respond }: any) => {
    const sessionKey = readSessionKey(params);
    if (!sessionKey) {
      refuseSessionKey(respond, params);
      return;
    }
    try {
      const changed = sessionIndexMarkRead(sessionKey);
      if (changed) {
        emitSessionIndexRead(sessionKey);
      }
      respond(true, { ok: true, changed });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to mark session read" });
    }
  },

  // --- Session index: query methods ---

  "session_index.list": async ({ params, respond, client }: any) => {
    const p = (params ?? {}) as Record<string, unknown>;
    const sessionKeys = Array.isArray(p.sessionKeys)
      ? p.sessionKeys.filter((value): value is string => typeof value === "string").map(normalizeSessionKey)
      : undefined;
    const relayTargetsOnly = p.relayTargetsOnly === true;
    const titleQuery = typeof p.query === "string" ? p.query.trim().slice(0, MAX_LIST_QUERY_CHARS) : "";
    const checkDeletedKeys = p.checkDeletedKeys === true;
    const projectId = typeof p.projectId === "string" ? p.projectId : undefined;
    const agentId = typeof p.agentId === "string" ? p.agentId : undefined;
    const excludeAgentIds = Array.isArray(p.excludeAgentIds)
      ? p.excludeAgentIds.filter((v): v is string => typeof v === "string")
      : undefined;
    const excludeSessionKeyContains = Array.isArray(p.excludeSessionKeyContains)
      ? p.excludeSessionKeyContains.filter((v): v is string => typeof v === "string")
      : undefined;
    const allowSessionKeyContains = Array.isArray(p.allowSessionKeyContains)
      ? p.allowSessionKeyContains.filter((v): v is string => typeof v === "string")
      : undefined;
    const helpers = p.helpers === "exclude" || p.helpers === "only" || p.helpers === "include" ? p.helpers : undefined;
    const kinds = Array.isArray(p.kinds)
      ? p.kinds.filter((v): v is ChatKind => typeof v === "string" && (CHAT_KINDS as readonly string[]).includes(v))
      : undefined;
    try {
      let matchAgentIds: string[] | undefined;
      if (titleQuery) {
        const needle = titleQuery.toLowerCase();
        const cfg = loadConfig();
        const cards = readAgentCardNames();
        const agentIds = new Set<string>([...listAgentIds(cfg), ...cards.keys()]);
        matchAgentIds = [...agentIds].filter((id) => {
          if (id.toLowerCase().includes(needle)) {
            return true;
          }
          const resolvedName = agentNameFrom({ agentId: id, card: cards.get(id) });
          return resolvedName.toLowerCase().includes(needle);
        });
      }
      const rows = sessionIndexList({
        agentId,
        projectId,
        sessionKeys,
        excludeAgentIds,
        excludeSessionKeyContains,
        allowSessionKeyContains,
        // The helper-chat axes the sidebar's cog sends; the store filters them
        // in SQL over depth and chatKind (an explicit kinds ask overrides the
        // standing key hiding above).
        helpers,
        kinds,
        isPinned: typeof p.isPinned === "boolean" ? p.isPinned : undefined,
        isArchived: typeof p.isArchived === "boolean" ? p.isArchived : undefined,
        unread: typeof p.unread === "boolean" ? p.unread : undefined,
        includeDeleted: relayTargetsOnly ? false : p.includeDeleted === true,
        onlyDeleted: relayTargetsOnly ? false : p.onlyDeleted === true,
        limit: typeof p.limit === "number" ? p.limit : undefined,
        offset: typeof p.offset === "number" ? p.offset : undefined,
        orderBy: p.orderBy === "createdAt" ? "createdAt" : p.orderBy === "lastTextAt" ? "lastTextAt" : "updatedAt",
        order: p.order === "asc" ? "asc" : "desc",
        minMessages: typeof p.minMessages === "number" ? p.minMessages : undefined,
        slim: p.slim === true,
        micro: p.micro === true,
        relayTargetsOnly: relayTargetsOnly || undefined,
        titleQuery: titleQuery || undefined,
        matchAgentIds,
      });
      // Trim each row for the wire (see toWireSessionRow): drop firstText
      // entirely and cap lastText to a preview. These two free-text fields
      // were the bulk of a 200-row sidebar page.
      const ownerVisibility = isOwnerVisibilityClient(client);
      const visibleRows = ownerVisibility ? rows : rows.map(redactSessionIndexRowForNonOwner);
      let sessions: Record<string, unknown>[] = visibleRows.map(toWireSessionRow);
      // micro: project each row down to ONLY the fields the sidebar renders.
      // (The SQL already selects fewer columns, but rowToSessionIndex re-expands
      // to the full typed shape with 0/null defaults; strip those back off the
      // wire so the payload is actually minimal -- drop null/undefined too.)
      if (p.micro === true) {
        sessions = sessions.map((r) => {
          const o: Record<string, unknown> = {};
          for (const k of MICRO_COLUMNS) {
            if (r[k] != null) {
              o[k] = r[k];
            }
          }
          // The room marker travels only for a chat other instances are in:
          // `room` is derived from the count, and a 0 on every other row would
          // be bytes on every page saying nothing.
          if (r.room != null) {
            o.room = r.room;
          } else {
            delete o.participantCount;
          }
          return o;
        });
      }
      // What each chat is FOR, from the one source every surface reads: the
      // session entry (see readChatDescriptions). Bounded to the page, one
      // batched point query per agent store over the keys just answered with,
      // and skipped in micro mode, where the projection above has already
      // dropped every field but the sidebar's own. The harness a chat runs on
      // (chat-harness.ts) is the sidebar's too, so a micro page reads the
      // entries of its harness chats alone; any other takes both from one read.
      // [0.3.244 shakedown, abnormality 11] A job chat carried its description
      // on session_team.tree and nothing on its catalogue row.
      const nameHarness = !withholdsSessionTarget(client);
      if (sessions.length > 0 && (p.micro !== true || nameHarness)) {
        const keyOf = (row: Record<string, unknown>): string =>
          typeof row.sessionKey === "string" ? row.sessionKey : "";
        const keys = sessions.map(keyOf).filter(Boolean);
        const entries = p.micro === true ? loadHarnessChatEntries(keys) : loadSessionEntriesForKeys(keys, loadConfig());
        const descriptions = p.micro === true ? new Map<string, string>() : readChatDescriptions(entries);
        sessions = sessions.map((row) => {
          const description = descriptions.get(keyOf(row));
          const described = description ? { ...row, description } : row;
          return nameHarness ? withChatHarness(described, keyOf(row), entries) : described;
        });
      }
      // Only run the COUNT query when the caller actually needs it
      const result: Record<string, unknown> = { sessions };
      if (checkDeletedKeys && sessionKeys && sessionKeys.length > 0) {
        const returnedKeys = new Set(rows.map((row) => row.sessionKey));
        const scopedProjectId = projectId?.trim() || undefined;
        const unscopedLookup = !scopedProjectId && !agentId && !relayTargetsOnly && !excludeAgentIds?.length;
        const deletedKeys: string[] = [];
        for (const key of new Set(sessionKeys.filter(Boolean))) {
          if (returnedKeys.has(key)) {
            continue;
          }
          const indexed = sessionIndexGet(key);
          if (indexed) {
            // Never leak whether a chat exists or is deleted in another project when scoped.
            if (scopedProjectId && indexed.projectId !== scopedProjectId) {
              continue;
            }
            if (indexed.deletedAt !== null) {
              deletedKeys.push(key);
            } else {
              try {
                if (getTrashItem(CHAT_TRASH_TYPE, key) !== null) {
                  deletedKeys.push(key);
                }
              } catch {
                // Fail closed on one unreadable Trash record instead of failing the whole lookup.
              }
            }
          } else if (unscopedLookup) {
            // Confirm absence from the runtime session store too so a live unindexed chat
            // (or a failed store probe) is never mislabeled deleted. Require both the
            // case-insensitive lookup (for legacy mixed-case keys) and the strict point
            // read to prove the row is genuinely missing rather than corrupt or unavailable.
            try {
              const loaded = loadSessionEntry(key);
              if (!loaded.entry && getSessionEntryStrict(loaded.storePath, loaded.canonicalKey).state === "missing") {
                deletedKeys.push(key);
              }
            } catch {
              // Fail closed: omit from deletedKeys when absence cannot be proven.
            }
          }
        }
        result.deletedKeys = deletedKeys;
      }
      if (p.includeTotal !== false) {
        result.total = sessionIndexCount({
          agentId,
          projectId,
          sessionKeys,
          excludeAgentIds,
          excludeSessionKeyContains,
          allowSessionKeyContains,
          isPinned: typeof p.isPinned === "boolean" ? p.isPinned : undefined,
          isArchived: typeof p.isArchived === "boolean" ? p.isArchived : undefined,
          unread: typeof p.unread === "boolean" ? p.unread : undefined,
          includeDeleted: relayTargetsOnly ? false : p.includeDeleted === true,
          onlyDeleted: relayTargetsOnly ? false : p.onlyDeleted === true,
          relayTargetsOnly: relayTargetsOnly || undefined,
          titleQuery: titleQuery || undefined,
          matchAgentIds,
        });
      }
      respond(true, result);
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to list session index" });
    }
  },

  "session_index.get": async ({ params, respond, client }: any) => {
    const sessionKey = readSessionKey(params);
    if (!sessionKey) {
      refuseSessionKey(respond, params);
      return;
    }
    try {
      await ensurePrimaryOwnerAdoptedForClient(client);
      const row = sessionIndexGet(sessionKey);
      const operatorId = resolveSidebarOperatorId(client);
      const lastOperatorAt = row && operatorId ? getOperatorLastAt(operatorId, row.sessionKey) : null;
      // How the chat draws its messages between agents, and the harness it runs on, from its own record.
      const entry = row ? loadSessionEntry(row.sessionKey).entry : undefined;
      const harness = row && !withholdsSessionTarget(client) ? harnessOfChat(row.sessionKey, entry) : undefined;
      const visibleRow = row
        ? stripSessionIndexRowLatenessBanners(
            isOwnerVisibilityClient(client) ? row : redactSessionIndexRowForNonOwner(row),
          )
        : row;
      respond(true, {
        session: visibleRow
          ? {
              ...withChatTrashState(visibleRow),
              ...chatDisplayFacts(visibleRow.sessionKey, entry),
              ...chatPictureFields(readStoredChatPicture(visibleRow.sessionKey)),
              ...(harness ? { harness } : {}),
              lastOperatorAt,
            }
          : visibleRow,
      });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to get session from index" });
    }
  },

  // Batch message-count lookup for a set of session keys -- backs the session-
  // card count badge (a parent + its spawned helpers, which can be 10-20 keys).
  // One indexed query, no transcript reads; missing keys are simply absent and
  // the UI defaults them to 0.
  /**
   * A chat's team: the lead chain above it and the helper chats below it.
   *
   * One shape for all three surfaces that show it -- the chat-input avatar
   * strip, the sidebar's slide-open, and the tree modal -- so they cannot
   * disagree about who is in a team. Fetched when a chat becomes the selected
   * one, not per row on a list load.
   */
  "session_team.get": async ({ params, respond, client }: any) => {
    const sessionKey = readSessionKey(params);
    if (!sessionKey) {
      refuseSessionKey(respond, params);
      return;
    }
    const rawWindow = Number(params?.activeWithinMs);
    const rawLimit = Number(params?.helperLimit);
    const rawMin = Number(params?.minHelpers);
    try {
      const team = readSessionTeam({
        sessionKey,
        activeWithinMs: Number.isFinite(rawWindow) && rawWindow > 0 ? rawWindow : undefined,
        helperLimit: Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : undefined,
        minHelpers: Number.isFinite(rawMin) && rawMin > 0 ? rawMin : undefined,
      });
      const visibleTeam =
        team && !isOwnerVisibilityClient(client)
          ? {
              ...team,
              leads: team.leads.map(redactTeamRowForNonOwner),
              current: team.current ? redactTeamRowForNonOwner(team.current) : null,
              helpers: {
                ...team.helpers,
                active: team.helpers.active.map(redactTeamRowForNonOwner),
              },
            }
          : team;
      respond(true, { team: visibleTeam });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to read session team" });
    }
  },

  /**
   * The whole team under a root, every level, for the tree modal.
   *
   * `{ rootKey }` or `{ sessionKey }` (the root is read off that row), plus an
   * optional `limit` (default 300, at most 1000). Answers `{ tree: { rootKey,
   * rows, truncated } }` with rows in the shape `session_team.get` uses, depth
   * first then key. Fetched once when the modal opens, never on a list load.
   */
  "session_team.tree": async ({ params, respond, client }: any) => {
    const rawRoot = typeof params?.rootKey === "string" ? normalizeSessionKey(params.rootKey) : "";
    if (rawRoot && !isWellFormedSessionKey(rawRoot)) {
      respond(false, {
        error: "invalid_request",
        message:
          `rootKey ${JSON.stringify(params.rootKey)} is not a session key: every segment must be non-empty ` +
          `(for example agent:<agentId>:<kind>:<id>).`,
      });
      return;
    }
    const sessionKey = rawRoot ? "" : readSessionKey(params);
    if (!rawRoot && !sessionKey) {
      refuseSessionKey(respond, params, "missing rootKey or sessionKey");
      return;
    }
    const rawLimit = Number(params?.limit);
    try {
      const tree = readSessionTeamTree({
        rootKey: rawRoot || undefined,
        sessionKey: sessionKey || undefined,
        limit: Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : undefined,
      });
      const visibleTree =
        tree && !isOwnerVisibilityClient(client)
          ? {
              ...tree,
              rows: tree.rows.map(redactTeamRowForNonOwner),
            }
          : tree;
      respond(true, { tree: visibleTree });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to read session team tree" });
    }
  },

  "session_index.counts": async ({ params, respond }: any) => {
    const sessionKeys = readSessionKeysParam(params);
    try {
      const counts = sessionIndexCountsByKeys(sessionKeys);
      respond(true, { counts });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to get session index counts" });
    }
  },

  // Clear the unread flag across one sidebar scope in a single statement.
  // `dryRun` returns the count alone so the confirmation can name a number
  // before anything is written. Each cleared chat emits the same read signal
  // opening one does, so every other client updates without a refetch.
  "session_index.mark_all_read": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client) && !isInternalGatewayRuntimeCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may mark all sessions read." });
      return;
    }
    const p = (params ?? {}) as Record<string, unknown>;
    try {
      // The kinds axis is the sidebar's Chats filter: Lead, Helpers, Scheduled
      // runs and so on. Marking read what the person cannot see under the
      // filter they chose is how a helper thread lost its unread mark from
      // the Lead view.
      const kinds = Array.isArray(p.kinds)
        ? p.kinds.filter((v): v is ChatKind => typeof v === "string" && (CHAT_KINDS as readonly string[]).includes(v))
        : undefined;
      if (p.participated === true) {
        await ensurePrimaryOwnerAdoptedForClient(client);
      }
      const participatedByOperatorId = p.participated === true ? resolveSidebarOperatorId(client) : undefined;
      if (p.participated === true && participatedByOperatorId === null) {
        respond(true, { count: 0 });
        return;
      }
      const result = sessionIndexMarkAllRead({
        projectId: typeof p.projectId === "string" && p.projectId ? p.projectId : undefined,
        agentId: typeof p.agentId === "string" && p.agentId ? p.agentId : undefined,
        kinds,
        ...(participatedByOperatorId ? { participatedByOperatorId } : {}),
        dryRun: p.dryRun === true,
      });
      if (result.sessionKeys.length > 0) {
        emitSessionIndexReadScope({
          projectId: typeof p.projectId === "string" ? p.projectId : undefined,
          agentId: typeof p.agentId === "string" ? p.agentId : undefined,
          ...(kinds && kinds.length > 0 ? { kinds } : {}),
          ...(p.participated === true ? { participated: true } : {}),
          count: result.count,
        });
      }
      respond(true, { count: result.count });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to mark chats read" });
    }
  },

  "session_index.search": async ({ params, respond, client }: any) => {
    const p = (params ?? {}) as Record<string, unknown>;
    const query = typeof p.query === "string" ? p.query.trim() : "";
    if (!query) {
      respond(false, { error: "missing query", message: "query is required." });
      return;
    }
    try {
      const ownerVisibility = isOwnerVisibilityClient(client);
      const rows = sessionIndexSearch(query, {
        agentId: typeof p.agentId === "string" ? p.agentId : undefined,
        projectId: typeof p.projectId === "string" ? p.projectId : undefined,
        includeDeleted: p.includeDeleted === true,
        limit: typeof p.limit === "number" ? p.limit : undefined,
        offset: typeof p.offset === "number" ? p.offset : undefined,
        orderBy: p.orderBy === "createdAt" ? "createdAt" : p.orderBy === "lastTextAt" ? "lastTextAt" : "updatedAt",
        order: p.order === "asc" ? "asc" : "desc",
        ...(ownerVisibility ? {} : { acceptRow: (row) => rowMatchesVisibleSearchForNonOwner(row, query) }),
      });
      // Drop firstText from the wire (never rendered by the UI); see list above.
      const visibleRows = ownerVisibility ? rows : rows.map(redactSessionIndexRowForNonOwner);
      const sessions = visibleRows.map(toWireSessionRow);
      respond(true, { sessions });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to search session index" });
    }
  },

  "session_index.stats": async ({ respond }: any) => {
    try {
      const stats = sessionIndexStats();
      respond(true, stats);
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to get session index stats" });
    }
  },

  "session_index.usage": async ({ params, respond }: any) => {
    try {
      const p = (params ?? {}) as Record<string, unknown>;
      const windowHours = typeof p.windowHours === "number" ? p.windowHours : 5;
      const usage = sessionIndexUsage(windowHours);
      respond(true, usage);
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to get session usage" });
    }
  },

  // The gateway rebuilds the catalogue from the session store itself, a page at
  // a time (`session-index-rebuild.ts`); nothing round-trips through the
  // browser. The request takes no parameters. A UI bundle older than this
  // change still sends `{ sessions: [...] }` (from an unbounded sessions.list
  // that is now one page): the array is ignored rather than refused, so a tab
  // left open across the deploy still gets a full rebuild.
  "session_index.reindex": async ({ respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may rebuild the session index." });
      return;
    }
    const { job, alreadyRunning } = startSessionIndexRebuild(loadConfig());
    try {
      // Answer inside the client's 30 s request timeout. A store too large to
      // finish by then keeps rebuilding; its end lands as the session_index
      // domain event the sidebar refreshes on.
      const result = await withTimeout(() => job.done, {
        timeoutMs: REINDEX_RESPONSE_WAIT_MS,
        label: "session_index.reindex",
      });
      respond(true, { ok: true, alreadyRunning, ...result, stats: sessionIndexStats() });
    } catch (err: unknown) {
      if (TimeoutError.is(err)) {
        respond(true, { ok: true, running: true, alreadyRunning, ...job.progress() });
        return;
      }
      respond(false, { message: err instanceof Error ? err.message : "Failed to reindex sessions" });
    }
  },

  // Read-only "what's this thread's context usage right now" lookup. Backs
  // the composer-footer indicator gauge and any external monitor that wants
  // to show a thread's % full without joining session_index + sessions.json
  // client-side. Same shape as the `oc_context_usage` LLM tool returns, so
  // a UI and an agent see the same numbers. NOT throttled at the RPC layer
  // (the LLM tool wraps with a 60s cache; the UI fetches on poll cadence).
  // A valid session key that has no `session_index` row or session entry yet
  // (unsaved side chat, brand-new chat, or a race with deletion) answers
  // `ok: true` with an empty zeroed snapshot rather than failing `not_found`,
  // matching `session_index.get`.
  "session_index.context_usage": async ({ params, respond, client }) => {
    const sessionKey = readSessionKey(params);
    if (!sessionKey) {
      respond(false, { error: "sessionKey is required" });
      return;
    }
    try {
      const value = await getSessionContextUsage(sessionKey);
      const payload = value ?? emptySessionContextUsage(sessionKey);
      const visible =
        client && !isOwnerVisibilityClient(client) && !isInternalGatewayRuntimeCaller(client)
          ? {
              ...payload,
              authProfileId: null,
              ...(typeof payload.model === "string" ? { model: stripContextModelProfile(payload.model) } : {}),
              ...(typeof payload.modelOverride === "string"
                ? { modelOverride: stripContextModelProfile(payload.modelOverride) }
                : {}),
              ...(typeof payload.usageModel === "string"
                ? { usageModel: stripContextModelProfile(payload.usageModel) }
                : {}),
            }
          : payload;
      respond(true, visible);
    } catch (err: unknown) {
      respond(false, { message: err instanceof Error ? err.message : "Failed to read context usage" });
    }
  },

  "session_index.reconcile": async ({ params, respond, client }: any) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may reconcile the session index." });
      return;
    }
    const p = (params ?? {}) as Record<string, unknown>;
    const agentId = typeof p.agentId === "string" ? p.agentId : undefined;
    const liveKeys = Array.isArray(p.liveKeys)
      ? new Set(p.liveKeys.map((key) => normalizeSessionKey(String(key))))
      : undefined;
    if (!agentId || !liveKeys) {
      respond(false, { error: "agentId and liveKeys[] are required" });
      return;
    }
    try {
      const deleted = sessionIndexReconcile(agentId, liveKeys);
      if (deleted > 0) {
        emitSessionIndexUpdated("*", { action: "reconcile", agentId, deleted });
      }
      respond(true, { ok: true, deleted });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to reconcile session index" });
    }
  },
};
