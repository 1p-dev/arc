/**
 * Project scope: an Arc app reaches its whole project, and nothing in another (decision D-eb4868af24c2, 23 Nov
 * 2026: "project scope holds"). Every credential carries the project it was opened in, on the connection's mark
 * (`scopeProjectId`), and the gate asks `appProjectScope` once per app request, after the parameter table
 * (`handleGatewayRequest`); the broadcaster asks `appHearsPayload` once per event an app would hear.
 *
 * - Only the methods on `APP_ALLOWED_METHODS` reach here (`method-fence.ts`), and the table says how each is placed:
 *   a method that acts on a chat must name one in a parameter its handler reads, one that reads across chats or jobs
 *   is pinned to the app's project, and a job is named. A request the fence cannot place is refused, never left to a
 *   handler's default.
 * - A session the request names, under any of the names below, must be filed in the app's project. A key is looked
 *   up as sent and as the session store reads it (folded, a bare alias given its agent), and both must be in the
 *   project. A key with no row maps to the Default Project, so a new key is the Default Project's, and a crafted
 *   spelling of another project's key is refused whichever project the app is in. A session id names a chat by no
 *   key, so it is refused on every method.
 * - A project the request names (`projectId`, `project`) must be the app's own id, exactly: never a name, never
 *   `all`, never null.
 * - The reads that cover every project when they name none are pinned to the app's own (`APP_PROJECT_PINS`, from
 *   the table): the gate hands the handler the parameters with the project put in, so leaving it out reads only the
 *   app's project.
 * - `agent` names its session (`sessionKey`): an agent id alone resolves the agent's main session, wherever it is
 *   filed.
 * - A job a `job.*` call names (`jobId`) must be linked to the app's project.
 * - An event whose payload names a session (`sessionKey`) reaches the app only for a session in its project, an event
 *   about a chat that names none reaches no app, and neither does `projects.updated`.
 *
 * Pure: the session, key and job lookups are deps (`AppProjectLookup`), which the gateway builds from the project
 * and session stores (`gateway/app-project-lookup.ts`), so this folder stays a leaf.
 */

import { ErrorCodes, errorShape } from "../../gateway/protocol/schema/error-codes.js";
import type { ErrorShape } from "../../gateway/protocol/schema/types.js";
import type { AppConnectionMark } from "../app-credential.js";
import { APP_ALLOWED_METHODS } from "./allowed-methods.js";
import { appConnectionOf, type AppMarkedClient } from "./identity.js";

export const APP_OUTSIDE_PROJECT_CODE = "app_outside_project";

/** What the fence asks about the stores. */
export type AppProjectLookup = {
  /** The project a session is filed under; the Default Project for a key with no row. */
  projectOfSession: (sessionKey: string) => string;
  /** The key as the session store reads it: folded to lower case, a bare alias given its agent. */
  canonicalSessionKey: (sessionKey: string) => string;
  /** Is this job linked to this project. */
  jobInProject: (jobId: string, projectId: string) => boolean;
};

/** The gate's answer: refused, or allowed with the parameters to hand the handler when the fence pinned a project. */
export type AppProjectScope = { ok: true; params?: Record<string, unknown> } | { ok: false; error: ErrorShape };

/** Parameters that name a session on every method. */
const SESSION_KEY_PARAMS: readonly string[] = [
  "sessionKey",
  // `key` is the other spelling of `sessionKey` on most handlers (`session-key-param.ts`), whatever the family.
  "key",
  "rootKey",
  "sourceSessionKey",
  "targetSessionKey",
  "parentSessionKey",
  "rootSessionKey",
  "appendChildSessionKey",
  "childSessionKey",
  "makerSessionKey",
  "fromSessionKey",
  "toSessionKey",
];

/** Lists of session keys on every method (`session_index.archiveMany`, `session_index.counts`, `sessions.*`). */
const SESSION_KEY_LIST_PARAMS: readonly string[] = ["sessionKeys", "keys"];

/** Names that are a session key only in one family: `sessions.*` names its parent, and `trash.move` names chats in `items[]`. */
const SESSION_KEY_FAMILIES: ReadonlyArray<{
  prefix: string;
  names: readonly string[];
  lists: readonly string[];
  items: readonly string[];
}> = [
  { prefix: "sessions.", names: ["spawnedBy"], lists: [], items: [] },
  { prefix: "trash.", names: [], lists: [], items: ["items"] },
];

const PROJECT_PARAMS: readonly string[] = ["projectId", "project"];

/** Reads that cover every project when they name none, and the parameter that names one: the table's `pinned`. */
export const APP_PROJECT_PINS: Readonly<Record<string, "project" | "projectId">> = Object.fromEntries(
  Object.entries(APP_ALLOWED_METHODS).flatMap(([method, placed]) =>
    typeof placed === "object" && "pinned" in placed ? [[method, placed.pinned] as const] : [],
  ),
);

const isText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

function sessionKeysNamed(method: string, sent: Record<string, unknown>): string[] {
  const family = SESSION_KEY_FAMILIES.find((entry) => method.startsWith(entry.prefix));
  const named: unknown[] = [...SESSION_KEY_PARAMS, ...(family?.names ?? [])].map((name) => sent[name]);
  for (const name of [...SESSION_KEY_LIST_PARAMS, ...(family?.lists ?? [])]) {
    const list = sent[name];
    if (Array.isArray(list)) {
      named.push(...list);
    }
  }
  for (const name of family?.items ?? []) {
    const items = sent[name];
    for (const item of Array.isArray(items) ? items : []) {
      if (item && typeof item === "object") {
        named.push((item as { key?: unknown }).key, (item as { sessionKey?: unknown }).sessionKey);
      }
    }
  }
  return named.filter(isText);
}

/** Is this session in the app's project, both as sent and as the store reads it. */
export function appSessionInProject(app: AppConnectionMark, sessionKey: string, lookup: AppProjectLookup): boolean {
  const sent = sessionKey.trim();
  const spellings = new Set([sent, lookup.canonicalSessionKey(sent).trim()].filter(Boolean));
  return [...spellings].every((key) => lookup.projectOfSession(key) === app.scopeProjectId);
}

function outside(what: string): AppProjectScope {
  return {
    ok: false,
    error: errorShape(ErrorCodes.INVALID_REQUEST, `an app reaches its own project only: ${what}`, {
      details: { code: APP_OUTSIDE_PROJECT_CODE },
    }),
  };
}

function refusalOf(
  method: string,
  sent: Record<string, unknown>,
  app: AppConnectionMark,
  lookup: AppProjectLookup,
): AppProjectScope | null {
  if (sent.sessionId !== undefined) {
    return outside("a session id names a chat by no key; name it by key");
  }
  const placed = Object.hasOwn(APP_ALLOWED_METHODS, method) ? APP_ALLOWED_METHODS[method] : undefined;
  if (placed && typeof placed === "object" && "chat" in placed && !placed.chat.some((name) => isText(sent[name]))) {
    return outside(`${method} names the chat it acts on (${placed.chat.join(" or ")}); with none, a default would pick one`);
  }
  if (placed === "job" && !isText(sent.jobId)) {
    return outside(`${method} names the job it acts on (jobId)`);
  }
  for (const name of PROJECT_PARAMS) {
    if (sent[name] !== undefined && sent[name] !== app.scopeProjectId) {
      return outside(`${name} names another project`);
    }
  }
  if (sessionKeysNamed(method, sent).some((key) => !appSessionInProject(app, key, lookup))) {
    return outside("the session is in another project");
  }
  if (method.startsWith("job.") && isText(sent.jobId) && !lookup.jobInProject(sent.jobId.trim(), app.scopeProjectId)) {
    return outside("the job is in another project");
  }
  return null;
}

/** The gate's answer for an app's request by the projects it names; allowed for any other connection. */
export function appProjectScope(
  method: string,
  params: unknown,
  client: AppMarkedClient,
  lookup: AppProjectLookup,
): AppProjectScope {
  const app = appConnectionOf(client);
  if (!app) {
    return { ok: true };
  }
  const sent = params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
  let refusal: AppProjectScope | null;
  try {
    refusal = refusalOf(method, sent, app, lookup);
  } catch {
    // A store read that fails is no answer, and no answer is a refusal: the fence fails closed.
    return outside("the project could not be checked");
  }
  if (refusal) {
    return refusal;
  }
  const pin = Object.hasOwn(APP_PROJECT_PINS, method) ? APP_PROJECT_PINS[method] : undefined;
  return pin && sent[pin] === undefined ? { ok: true, params: { ...sent, [pin]: app.scopeProjectId } } : { ok: true };
}

/**
 * Events about a chat: the payload must name it (`sessionKey`), or the event cannot be placed in a project and no app
 * hears it. `arc.changed` always names the session a change is about, so the shipped app keeps its live updates.
 */
const CHAT_EVENTS: ReadonlySet<string> = new Set([
  "agent",
  "chat",
  "session.message",
  "session.tool",
  "session.participants.changed",
  "ui.cards.changed",
  "panels.changed",
  "sessions.changed",
  "arc.changed",
]);

/** Events that name entities of any project and no chat: the project fence cannot place them, so no app hears them. */
const UNPLACED_EVENTS: ReadonlySet<string> = new Set(["projects.updated"]);

/**
 * Does the app hear an event with this payload: yes unless it names a session (`sessionKey`) outside the app's
 * project. Given the event's name, an event about a chat that names none, and an event nothing can place
 * (`projects.updated`), are heard by no app. A lookup that throws answers no, so one bad read cannot stop the
 * broadcast to every other connection.
 */
export function appHearsPayload(
  app: AppConnectionMark,
  payload: unknown,
  lookup: AppProjectLookup,
  event?: string,
): boolean {
  if (event !== undefined && UNPLACED_EVENTS.has(event)) {
    return false;
  }
  const sessionKey = payload && typeof payload === "object" ? (payload as { sessionKey?: unknown }).sessionKey : undefined;
  if (!isText(sessionKey)) {
    return event === undefined || !CHAT_EVENTS.has(event);
  }
  try {
    return appSessionInProject(app, sessionKey, lookup);
  } catch {
    return false;
  }
}
