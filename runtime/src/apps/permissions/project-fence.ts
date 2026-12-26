/**
 * Project scope: an Arc app reaches its project, and nothing in another (decision D-eb4868af24c2, 23 Nov 2026; Frank's
 * design of 24 Nov 2026). An app's token is bound to the person, and each call carries the project the host holds
 * (`call.project`, stamped on the request frame by the app's host page, never by the app), so a switch of project is
 * the next call's project. The gate asks `appProjectScope` once per app request, after the parameter table
 * (`handleGatewayRequest`); the broadcaster asks `appHearsPayload` once per event an app would hear.
 *
 * - The method registry decides what the call may do (`gateway/method-project-scope.ts`): a project-scoped method is
 *   held to its declared filter, and an instance-wide method, or one that declares no scope, holds nothing to a
 *   project. This installation's apps are the operator (Frank, 24 Nov 2026, 23:00-23:03): they reach those as the
 *   operator's page does, and only an app that is not this installation's (`appIsThisInstallations`, none yet) is
 *   refused them. A call no longer passes because it happens to name one of the app's own things; the declared filter
 *   decides:
 *   - `chat`: the request must name the chat the method acts on, in a parameter its handler reads, and it must be
 *     filed in the project;
 *   - `pin`: the reads that cover every project when they name none are handed the project in the parameter that
 *     names one (`APP_PROJECT_PINS`, from the declarations), and any other project is refused;
 *   - `job`: the job named in `jobId` must be linked to the project;
 *   - `stamp`: nothing is named; the call is held to its project.
 * - A session the request names, under any of the names below, must be filed in the project. A key is looked up as
 *   sent and as the session store reads it (folded, a bare alias given its agent), and both must be in the project. A
 *   key with no row maps to the Default Project, so a new key is the Default Project's, and a crafted spelling of
 *   another project's key is refused whichever project the app is in. A session id names a chat by no key, so it is
 *   refused on every method.
 * - A project the request names (`projectId`, `project`) must be the call's project, exactly: never a name, never
 *   `all`, never null.
 * - Whatever else the request names, by value at any depth (`project-touch.ts`), must not be another project's: a
 *   chat, a project, or an entity the link table holds. A flag that asks for every project (`allProjects`) is refused,
 *   and so is a request too large to read. This only refuses; it never lets a call through.
 * - An event reaches the app by the events registry (`gateway/event-project-scope.ts`): one about a chat only for a
 *   chat in the project the connection currently holds, an ambient one always, and an instance-wide one or one that
 *   declares nothing to this installation's apps only.
 *
 * Pure: the session, key and job lookups are deps (`AppProjectLookup`), which the gateway builds from the project
 * and session stores (`gateway/app-project-lookup.ts`), so this folder stays a leaf.
 */

import { eventProjectScopeOf } from "../../gateway/event-project-scope.js";
import { PROJECT_SCOPED_METHODS } from "../../gateway/method-project-scope-declarations.js";
import { projectScopeOf } from "../../gateway/method-project-scope.js";
import { ErrorCodes, errorShape } from "../../gateway/protocol/schema/error-codes.js";
import type { ErrorShape } from "../../gateway/protocol/schema/types.js";
import type { AppConnectionMark } from "../app-credential.js";
import { appIsThisInstallations } from "./access.js";
import { appConnectionOf, type AppMarkedClient } from "./identity.js";
import { pretendRefusal } from "./pretend-fence.js";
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
   * The session an active run belongs to, or undefined when none is (a run that ended, one nobody started). Absent
   * from a stand-in lookup, which then places no run. The gate builds it from the live run table per call.
   */
  sessionOfRun?: (runId: string) => string | undefined;
  /**
   * The project a session is filed under when it has a row, and null when it has none (unlike `projectOfSession`,
   * which answers the Default Project then). Absent from a stand-in lookup. It places a bare alias (`main`) that
   * a handler reads as a chat under a name no table knows.
   */
  filedProjectOfSession?: (sessionKey: string) => string | null;
  /**
   * Is this a project the config names as pretend (`pretend-fence.ts`). Absent from a stand-in lookup, which has none.
   * It throws when the config cannot be read, and the fence then refuses the call.
   */
  isPretendProject?: (projectId: string) => boolean;
  /**
   * The chat(s) this operator request touches (asking chat and any explicit `replyTo`),
   * from the stored request; none when it has no asking chat or is not there.
   */
  sessionOfRequest?: (requestId: string) => string | readonly string[] | null | undefined;
  /**
   * Whether a `siteWide: true` mark is still backed by a stored `scope: "site"` page item for this app (and still
   * carries any required one-time confirmation). Checked live on every call and event so revoking site-wide scope
   * stops widened reach immediately on live connections. Fails closed to `false` when omitted.
   */
  isSiteWideActive?: (app: AppConnectionMark) => boolean;
};

/** The answer: refused, or held, with the project the call was held to and the parameters with any pin put in. */
export type AppProjectScope =
  | { ok: true; project?: string; params?: Record<string, unknown>; siteWide?: true }
  | { ok: false; error: ErrorShape };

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

/** Reads that cover every project when they name none, and the parameter that names one: the registry's `pin`. */
export const APP_PROJECT_PINS: Readonly<Record<string, "project" | "projectId">> = Object.fromEntries(
  Object.entries(PROJECT_SCOPED_METHODS).flatMap(([method, declared]) =>
    declared.scope === "project" && declared.filter.by === "pin" ? [[method, declared.filter.param] as const] : [],
  ),
);

const isText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const isWildcardAll = (value: string): boolean => value.trim().toLowerCase() === "all";

/**
 * Whether `app` currently holds active whole-site scope. Fails closed when `lookup.isSiteWideActive` is absent so no
 * lookup can silently honor a stale static `siteWide: true` mark.
 */
function isActiveSiteWide(app: AppConnectionMark, lookup: AppProjectLookup): boolean {
  if (app.siteWide !== true || !lookup.isSiteWideActive) {
    return false;
  }
  return lookup.isSiteWideActive(app);
}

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
export function appSessionInProject(
  app: AppConnectionMark,
  sessionKey: string,
  lookup: AppProjectLookup,
  project: string = app.scopeProjectId,
): boolean {
  const sent = sessionKey.trim();
  const spellings = new Set([sent, lookup.canonicalSessionKey(sent).trim()].filter(Boolean));
  return [...spellings].every((key) => lookup.projectOfSession(key) === project);
}

function outside(what: string): AppProjectScope {
  return {
    ok: false,
    error: errorShape(ErrorCodes.INVALID_REQUEST, `an app reaches its own project only: ${what}`, {
      details: { code: APP_OUTSIDE_PROJECT_CODE },
    }),
  };
}

/** Where an id-shaped string in a request stands: another project's, or not (the app's, shared, or nobody's). */
function isAnotherProjects(id: string, project: string, lookup: AppProjectLookup): boolean {
  if (lookup.isProject?.(id)) {
    return id !== project;
  }
  const linked = lookup.entityProjects?.(id) ?? [];
  const filed = lookup.filedProjectOfSession?.(lookup.canonicalSessionKey(id)) ?? null;
  return (linked.length > 0 && !linked.includes(project)) || (filed !== null && filed !== project);
}

/** What an app's call carries beside its request: the project its host stamped on the frame. */
/**
 * Which chats a cascade an app's call sets off may reach: stopping a chat's subagents after `chat.abort` walks every
 * run that chat controls, and a subagent moved to another project is no longer the call's (the #206 delta review,
 * P3 2). Undefined for any other caller, whose cascade is unchanged. A lookup that throws keeps the child out.
 */
export function appCascadeFilter(
  client: AppMarkedClient,
  lookup: AppProjectLookup,
): ((sessionKey: string) => boolean) | undefined {
  const app = appConnectionOf(client);
  if (!app) {
    return undefined;
  }
  try {
    if (isActiveSiteWide(app, lookup)) {
      return undefined;
    }
  } catch {
    return () => false;
  }
  const project = appCallProject(app);
  return (sessionKey) => {
    try {
      return appSessionInProject(app, sessionKey, lookup, project);
    } catch {
      return false;
    }
  };
}

export type AppCall = { project?: unknown };

export type AppCallProjectOptions = {
  /** Live-checked site-wide state; fails closed to `false` when omitted. */
  siteWide?: boolean;
  /** Request parameters: for a site-wide mark, a held project named in `projectId`/`project` wins. */
  params?: Record<string, unknown>;
  /** Whether the project store holds a project id. */
  isProject?: (value: string) => boolean;
};

/**
 * The project a call is held to:
 * - For a live-verified site-wide call (`options?.siteWide === true`, including project apps), the project the call
 *   names (any project the store holds), else the host's current project (`call.project`, then `currentProjectId`,
 *   then `scopeProjectId`).
 * - Otherwise (project-held mark or omitted live check), a project's own app is always held to its `scopeProjectId`;
 *   an Arc app takes the host's stamped project, else the connection's last project, else `scopeProjectId`.
 */
export function appCallProject(app: AppConnectionMark, call?: AppCall, options?: AppCallProjectOptions): string {
  const siteWide = options?.siteWide === true;
  if (app.source === "project" && !siteWide) {
    return app.scopeProjectId;
  }
  if (siteWide && options?.params && options.isProject) {
    const named = namedProject(options.params);
    if (named !== undefined && options.isProject(named)) {
      return named;
    }
  }
  const stamped = typeof call?.project === "string" ? call.project.trim() : "";
  return stamped || app.currentProjectId || app.scopeProjectId;
}

/** A refusal, or null when the request holds to the call's project under the method's declared filter. */
function refusalOf(
  method: string,
  params: unknown,
  sent: Record<string, unknown>,
  app: AppConnectionMark,
  lookup: AppProjectLookup,
  project: string,
  siteWide: boolean,
): AppProjectScope | null {
  const declared = projectScopeOf(method);
  if (declared?.scope !== "project") {
    // An instance-wide or undeclared method holds nothing to a project: this installation's apps reach it as the
    // operator's page does (Frank, 24 Nov 2026, 23:00-23:03), and any other app is refused it. `siteWide` never opens
    // a method that was never project-scoped.
    return appIsThisInstallations(app) ? null : outside(`${method} has no project scope`);
  }
  if (sent.sessionId !== undefined) {
    return outside("a session id names a chat by no key; name it by key");
  }
  // The declared filter: what the method acts on must be named, and (unless site-wide) be the project's.
  const filter = declared.filter;
  if (filter.by === "chat" && !filter.params.some((name) => isText(sent[name]))) {
    return outside(
      `${method} names the chat it acts on (${filter.params.join(" or ")}); with none, a default would pick one`,
    );
  }
  if (filter.by === "job") {
    if (!isText(sent.jobId)) {
      return outside(`${method} names the job it acts on (jobId)`);
    }
    if (!siteWide && !lookup.jobInProject(sent.jobId.trim(), project)) {
      return outside("the job is in another project");
    }
  }
  if (!siteWide) {
    for (const name of PROJECT_PARAMS) {
      if (sent[name] !== undefined && sent[name] !== project) {
        return outside(`${name} names another project`);
      }
    }
    if (sessionKeysNamed(method, sent).some((key) => !appSessionInProject(app, key, lookup, project))) {
      return outside("the session is in another project");
    }
  } else {
    for (const name of PROJECT_PARAMS) {
      const value = sent[name];
      if (value === undefined) {
        continue;
      }
      if (typeof value !== "string" || !value.trim()) {
        return outside(`${name} names no project`);
      }
      if (!isWildcardAll(value) && lookup.isProject && !lookup.isProject(value)) {
        return outside(`${name} names a project the store does not hold`);
      }
    }
  }
  // A run names the chat it acts on by itself: `sessions.abort` acts on the chat the run belongs to, whatever `key`
  // said. So the run must be one the fence can place and in the chat the call names; only the other-project check is
  // skipped when site-wide.
  if (sent.runId !== undefined) {
    const runId = typeof sent.runId === "string" ? sent.runId.trim() : "";
    const runKey = runId ? lookup.sessionOfRun?.(runId) : undefined;
    if (!runKey) {
      return outside("the run is not one the fence can place in the project");
    }
    if (!siteWide && !appSessionInProject(app, runKey, lookup, project)) {
      return outside("the run belongs to a chat of another project");
    }
    const runChat = lookup.canonicalSessionKey(runKey).trim();
    if (!sessionKeysNamed(method, sent).some((key) => lookup.canonicalSessionKey(key).trim() === runChat)) {
      return outside("the run belongs to another chat than the call names");
    }
  }
  // Whatever else it names, by value: the size limit always holds; widening flags and other-project session/id checks
  // are skipped for an active site-wide mark.
  const touches = readTouches(params);
  if (touches.tooLarge) {
    return outside("the request is too large to check");
  }
  if (!siteWide) {
    if (touches.widened) {
      return outside("the request asks for every project");
    }
    if (touches.sessionKeys.some((key) => !appSessionInProject(app, key, lookup, project))) {
      return outside("the session is in another project");
    }
    if (touches.ids.some((id) => isAnotherProjects(id, project, lookup))) {
      return outside("the request names another project's resource");
    }
  }
  return null;
}

/** The gate's answer for an app's request, held to the call's project; allowed for any other connection. */
export function appProjectScope(
  method: string,
  params: unknown,
  client: AppMarkedClient,
  lookup: AppProjectLookup,
  call?: AppCall,
): AppProjectScope {
  const app = appConnectionOf(client);
  if (!app) {
    return { ok: true };
  }
  const sent =
    params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
  let project: string;
  let siteWide = false;
  let refusal: AppProjectScope | null;
  try {
    siteWide = isActiveSiteWide(app, lookup);
    project = appCallProject(app, call, { siteWide });
    // A stamped project other than what a project-held project app is bound to is refused.
    if (!siteWide && typeof call?.project === "string" && call.project.trim() && call.project.trim() !== project) {
      return outside("the call names another project than the app's own");
    }
    // The project is context, not authority (Arc lead, 25 Nov 2026, 11:34): this installation's app (or a site-wide
    // mark) that names a project in the call (`projectId`, `project`) is held to that one, as the UI switches project,
    // and everything else the call names is judged against it. A call that names none stays on the host's current one.
    const named = siteWide || appIsThisInstallations(app) ? namedProject(sent) : undefined;
    if (named !== undefined && named !== project && !(siteWide && isWildcardAll(named))) {
      // A project-held app in a pretend project does not switch away by naming another (`pretend-fence.ts`).
      if (!siteWide && lookup.isPretendProject?.(project)) {
        return outside("an app in a pretend project names no other project");
      }
      if (!lookup.isProject?.(named)) {
        return outside("the call names a project the store does not hold");
      }
      project = named;
    }
    if (lookup.isProject && !lookup.isProject(project)) {
      return outside("the call's project is not one the store holds");
    }
    refusal = refusalOf(method, params, sent, app, lookup, project, siteWide);
    // A call that holds to a pretend project is held inside it unless the mark is actively site-wide (confirmed once).
    if (!refusal && !siteWide && lookup.isPretendProject?.(project)) {
      const why = pretendRefusal({
        method,
        sent,
        sessionInProject: (key) => appSessionInProject(app, key, lookup, project),
        sessionOfRequest: lookup.sessionOfRequest,
      });
      refusal = why ? outside(why) : null;
    }
  } catch {
    // A store read that fails is no answer, and no answer is a refusal: the fence fails closed.
    return outside("the project could not be checked");
  }
  if (refusal) {
    return refusal;
  }
  if (siteWide) {
    return { ok: true, project, siteWide: true };
  }
  const pin = Object.hasOwn(APP_PROJECT_PINS, method) ? APP_PROJECT_PINS[method] : undefined;
  return pin && sent[pin] === undefined
    ? { ok: true, project, params: { ...sent, [pin]: project } }
    : { ok: true, project };
}

/** The one project a call names in its project parameters, when they agree; undefined when it names none or two. */
function namedProject(sent: Record<string, unknown>): string | undefined {
  // Exactly as sent: a project id with spaces round it is no project the store holds, so it is refused, not trimmed.
  const named = new Set(PROJECT_PARAMS.map((name) => sent[name]).filter((value): value is string => isText(value)));
  return named.size === 1 ? [...named][0] : undefined;
}

/**
 * Does the app hear an event with this payload. Given the event's name, the events registry decides
 * (`gateway/event-project-scope.ts`): an event about a chat is heard only for a chat filed, as the stores hold it now,
 * in the project the connection currently holds (or for any project when the mark is actively site-wide); an ambient
 * one is heard; an instance-wide one, and one that declares nothing, are heard by this installation's apps outside a
 * pretend project (or with active whole-site scope), matching `pretendRefusal` on instance-wide methods.
 * Without a name the payload alone decides: a session it names must be in the project (unless actively site-wide). A
 * lookup that throws answers no, so one bad read cannot stop the broadcast to every other connection.
 */
export function appHearsPayload(
  app: AppConnectionMark,
  payload: unknown,
  lookup: AppProjectLookup,
  event?: string,
): boolean {
  const declared = event === undefined ? undefined : eventProjectScopeOf(event);
  if (event !== undefined && (declared === undefined || declared === "instance")) {
    // An instance-wide or undeclared event: this installation's apps hear it as the operator's page does,
    // except when held inside a pretend project without active whole-site scope (`pretend-fence.ts`).
    if (!appIsThisInstallations(app)) {
      return false;
    }
    try {
      if (isActiveSiteWide(app, lookup)) {
        return true;
      }
      const project = app.source === "project" ? app.scopeProjectId : (app.currentProjectId ?? app.scopeProjectId);
      return !lookup.isPretendProject?.(project);
    } catch {
      return false;
    }
  }
  if (declared === "ambient") {
    return true;
  }
  const sessionKey =
    payload && typeof payload === "object" ? (payload as { sessionKey?: unknown }).sessionKey : undefined;
  if (!isText(sessionKey)) {
    return declared !== "chat";
  }
  try {
    if (isActiveSiteWide(app, lookup)) {
      return true;
    }
    const project = app.source === "project" ? app.scopeProjectId : (app.currentProjectId ?? app.scopeProjectId);
    return appSessionInProject(app, sessionKey, lookup, project);
  } catch {
    return false;
  }
}
