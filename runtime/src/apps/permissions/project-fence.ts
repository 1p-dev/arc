/**
 * Project scope: an Arc app reaches its whole project, and nothing in another (decision D-eb4868af24c2, 23 Nov
 * 2026: "project scope holds"). Every credential carries the project it was opened in, on the connection's mark
 * (`scopeProjectId`), and the gate asks `appProjectScope` once per app request, after the parameter table
 * (`handleGatewayRequest`); the broadcaster asks `appHearsPayload` once per event an app would hear.
 *
 * - There is no method list: whatever method an app calls, the fence resolves what the request touches, by the names
 *   it travels under and by its values (`project-touch.ts`), and every session, project, job and linked entity it
 *   names must be the app's own. A call that names nothing the fence can place in the app's project is refused: an
 *   unknown or new method is safe by default. The few methods with no project scope are refused at the gate
 *   (`unscoped-methods.ts`).
 * - A session the request names, under any of the names below, must be filed in the app's project. A key is looked
 *   up as sent and as the session store reads it (folded, a bare alias given its agent), and both must be in the
 *   project. A key with no row maps to the Default Project, so a new key is the Default Project's, and a crafted
 *   spelling of another project's key is refused whichever project the app is in. A session id names a chat by no
 *   key, so it is refused on every method.
 * - A project the request names (`projectId`, `project`) must be the app's own id, exactly: never a name, never
 *   `all`, never null.
 * - The reads that cover every project when they name none are pinned to the app's own (`APP_PROJECT_PINS`): the gate
 *   hands the handler the parameters with the project put in, so leaving it out reads only the app's project. The
 *   pin counts as naming the app's project.
 * - A string shaped like a session key is a chat, and an id-shaped string that the link table or the project store
 *   holds is that entity, wherever in the request it sits, under any name. A flag that asks for every project
 *   (`allProjects`) is refused. A request too large to read whole is refused.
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
import { appConnectionOf, type AppMarkedClient } from "./identity.js";
import { readTouches } from "./project-touch.js";

export const APP_OUTSIDE_PROJECT_CODE = "app_outside_project";

/** What the fence asks about the stores. */
export type AppProjectLookup = {
  /** The project a session is filed under; the Default Project for a key with no row. */
  projectOfSession: (sessionKey: string) => string;
  /** The key as the session store reads it: folded to lower case, a bare alias given its agent. */
  canonicalSessionKey: (sessionKey: string) => string;
  /** Is this job linked to this project. */
  jobInProject: (jobId: string, projectId: string) => boolean;
  /**
   * The projects that link an entity of any type under this id (a job, flow, team, agent...); none when no project
   * does. Absent from a stand-in lookup, which then places no id by value.
   */
  entityProjects?: (entityId: string) => readonly string[];
  /** Is this the id of a project the store holds. Absent from a stand-in lookup. */
  isProject?: (value: string) => boolean;
  /**
   * The project a session is filed under when it has a row, and null when it has none (unlike `projectOfSession`,
   * which answers the Default Project then). Absent from a stand-in lookup. It places a bare alias (`main`) that
   * a handler reads as a chat under a name no table knows.
   */
  filedProjectOfSession?: (sessionKey: string) => string | null;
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

/** Reads that cover every project when they name none, and the parameter that names one. */
export const APP_PROJECT_PINS: Readonly<Record<string, "project" | "projectId">> = {
  "journal.query": "project",
  "session_index.list": "projectId",
  "session_index.search": "projectId",
  "job.list": "projectId",
  // Not a read, but a chat an app starts is filed in the app's project rather than the Default Project.
  "sessions.create": "projectId",
};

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

/**
 * Where an id-shaped string in a request stands: the app's project's, another's, or nobody's the stores know. It may be
 * a project, an entity the link table holds, or a bare alias of a chat that has a row.
 */
function placeId(id: string, app: AppConnectionMark, lookup: AppProjectLookup): "own" | "other" | "none" {
  if (lookup.isProject?.(id)) {
    return id === app.scopeProjectId ? "own" : "other";
  }
  const linked = lookup.entityProjects?.(id) ?? [];
  const filed = lookup.filedProjectOfSession?.(lookup.canonicalSessionKey(id)) ?? null;
  if ((linked.length > 0 && !linked.includes(app.scopeProjectId)) || (filed !== null && filed !== app.scopeProjectId)) {
    return "other";
  }
  return linked.length > 0 || filed !== null ? "own" : "none";
}

/** A refusal, or how many things the request names that the fence placed in the app's project. */
function placeRequest(
  method: string,
  params: unknown,
  sent: Record<string, unknown>,
  app: AppConnectionMark,
  lookup: AppProjectLookup,
): { refusal: AppProjectScope } | { placed: number } {
  const refuse = (what: string) => ({ refusal: outside(what) });
  if (sent.sessionId !== undefined) {
    return refuse("a session id names a chat by no key; name it by key");
  }
  if (method === "agent" && !isText(sent.sessionKey)) {
    return refuse("agent names the session it sends to (sessionKey); an agent id alone reaches its main session");
  }
  let placed = 0;
  for (const name of PROJECT_PARAMS) {
    if (sent[name] !== undefined) {
      if (sent[name] !== app.scopeProjectId) {
        return refuse(`${name} names another project`);
      }
      placed += 1;
    }
  }
  const named = sessionKeysNamed(method, sent);
  if (named.some((key) => !appSessionInProject(app, key, lookup))) {
    return refuse("the session is in another project");
  }
  placed += named.length;
  if (method.startsWith("job.") && isText(sent.jobId)) {
    if (!lookup.jobInProject(sent.jobId.trim(), app.scopeProjectId)) {
      return refuse("the job is in another project");
    }
    placed += 1;
  }
  // What the request names by its values, under any name and at any depth (`project-touch.ts`).
  const touches = readTouches(params);
  if (touches.tooLarge) {
    return refuse("the request is too large to check");
  }
  if (touches.widened) {
    return refuse("the request asks for every project");
  }
  for (const key of touches.sessionKeys) {
    if (!appSessionInProject(app, key, lookup)) {
      return refuse("the session is in another project");
    }
    placed += 1;
  }
  for (const id of touches.ids) {
    const where = placeId(id, app, lookup);
    if (where === "other") {
      return refuse("the request names another project's resource");
    }
    if (where === "own") {
      placed += 1;
    }
  }
  return { placed };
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
  let placed: { refusal: AppProjectScope } | { placed: number };
  try {
    placed = placeRequest(method, params, sent, app, lookup);
  } catch {
    // A store read that fails is no answer, and no answer is a refusal: the fence fails closed.
    return outside("the project could not be checked");
  }
  if ("refusal" in placed) {
    return placed.refusal;
  }
  const pin = Object.hasOwn(APP_PROJECT_PINS, method) ? APP_PROJECT_PINS[method] : undefined;
  if (placed.placed === 0 && !pin) {
    // A new method, or a known one asked for nothing: what it touches cannot be placed in the app's project.
    return outside("the call names nothing the fence can place in the app's project");
  }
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
