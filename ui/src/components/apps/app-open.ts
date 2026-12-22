import { isAllowedLinkHref, isWorkspaceHref, MAX_HREF_CHARS } from "@/lib/link-allow-list";
import { chatPathForSessionKey, parseChatRoute } from "@/lib/chat-routes";
import { parseWorkspaceHref } from "@/lib/workspace-link";
import { INBOX_TAB_SEGMENTS, inboxPathFor } from "@/components/inbox-unified/inbox-entry-seam";
import { APP_PORT_KINDS, isValidEntryId } from "./app-frame-protocol";
import type { UiRequest } from "./app-session";

/**
 * An app asking its page to open something: a chat, a session, an agent or a job (operator, 23 Nov 2026; the org
 * view's part 1), or an outside page (`link`, A-1126-29). The frame sends `{ t: "open", kind, ref, draft? }` over its
 * port, and the page opens it only when the person may open it and it is in the app's own project. Anything else is
 * ignored, with no answer, so an app learns nothing about what it was not already shown.
 *
 * - Only the port carries it, and the port is the frame's alone (`app-bridge-handshake.ts`): no other window or origin
 *   can send one, and a window message of this shape is not read at all.
 * - The message is exactly `{ t, kind, ref }`, plus `draft` for a chat. A chat's or session's `ref` is a session key
 *   whose every segment is plain (no `.` or `..`, no slash, query or scheme), and its path must read back on the chat
 *   page as that same session. An agent's is an agent id, a job's a job id, each of plain characters.
 * - A link's `ref` is an outside address (`readLink`): `https:` only, on the cards' allow-list, with no user name or
 *   password. It opens in a new tab with no opener (`openLink`, `app-open-actions.ts`); the frame's sandbox has no
 *   popups and no top navigation, so this is the one way an app's link leaves it.
 * - An `inbox` ask opens the operator's own Inbox over the page (`openInbox`), on the entry whose id is `ref` (the strict
 *   entry-id shape, `isValidEntryId`) or on its list for "". It asks nothing of the app's project: the Inbox reads with
 *   the page's own connection and shows only what the person may see, so an id they cannot see opens on nothing, and
 *   the app is told nothing either way.
 * - `draft` is plain text of at most `APP_OPEN_DRAFT_MAX_CHARS`, for a chat only: it prefills the composer and is never
 *   sent by itself. The person reads it and presses send (hard-to-undo answers, the plan's "Answer buttons").
 * - The page's OWN connection is asked, never the app's: the chat catalogue (`session_index.get`, out of the Trash
 *   and in the app's project) for a chat or session, the agents list for an agent, and for a job `job.get` and the
 *   project's own links (`project.links.list`: `job.get` carries no project, and the runtime's fence reads the same
 *   link). An agent is the person's own roster, not project data, and the runtime has no per-agent fence for an app.
 *   A link is in no project and the page's connection knows nothing of it, so nothing is asked for one.
 * - Only the person's hand opens anything, a link too: an ask is taken only while the page has user activation (a click
 *   or key in the frame counts, since activation reaches the page that holds it), and at most one a second
 *   (`createAppOpener`).
 */

export const APP_OPEN_KEY_MAX_CHARS = 512;
export const APP_OPEN_DRAFT_MAX_CHARS = 500;
export const APP_OPEN_PROMPT_MAX_CHARS = 500;
export const APP_OPEN_MAX_SKILLS = 8;
export const APP_OPEN_KINDS = ["chat", "session", "agent", "job", "link", "workspace", "inbox", "new-chat"] as const;
export type AppOpenKind = (typeof APP_OPEN_KINDS)[number];
/** The kinds that open a place in Arc. `link` and `workspace` open their own targets (`openLink`, `openWorkspace`). */
export type AppPlaceKind = Exclude<AppOpenKind, "link" | "workspace">;

export type AppOpenAsk = {
  kind: AppOpenKind;
  ref: string;
  draft?: string;
  prompt?: string;
  skills?: string[];
};

/** One segment of a session key after `agent`: starts with a letter, digit or one of `_@+-`, so never `.` or `..`. */
const KEY_SEGMENT = /^[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*$/;
/** An agent id as the runtime normalises one (`routing/session-key.ts`). */
const AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** Ids that are another route's name: `/agents/all` is the site-wide instructions, `/jobs/view` the jobs views. */
const RESERVED_AGENT_IDS: ReadonlySet<string> = new Set(["all"]);
const RESERVED_JOB_IDS: ReadonlySet<string> = new Set(["view"]);
/** The Inbox's tab names, which share its route with entry ids (`/inbox/history`): never taken as an entry. */
const RESERVED_ENTRY_IDS: ReadonlySet<string> = new Set(Object.values(INBOX_TAB_SEGMENTS));
// C0 controls but tab and line feed, DEL and the bidirectional overrides: a draft is text the person reads before sending.
// eslint-disable-next-line no-control-regex
const DRAFT_REFUSED = /[\u0000-\u0008\u000b-\u001f\u007f‪-‮⁦-⁩]/;
// Inside an address: controls (C0, DEL, C1), any white space, and the invisible and direction marks. The URL parser
// drops a tab or line break silently, so an address that carries one is refused rather than read as another.
// eslint-disable-next-line no-control-regex
const LINK_REFUSED = /[\u0000-\u001f\u007f-\u009f\s\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;

/**
 * An outside page: trimmed, on the cards' allow-list (`isAllowedLinkHref`, within its cap), then `https:` only, as the
 * list also takes `mailto:`, `tel:` and Arc's own paths. No user name or password. Read back as the address the browser
 * will open (`URL.href`), held to the same cap, so what was checked is exactly what opens.
 */
function readLink(ref: string): string | null {
  if (!isAllowedLinkHref(ref)) return null;
  const trimmed = ref.trim();
  if (LINK_REFUSED.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
  return url.href.length <= MAX_HREF_CHARS ? url.href : null;
}

function readSessionKey(ref: string): string | null {
  if (ref.length > APP_OPEN_KEY_MAX_CHARS) return null;
  const segments = ref.split(":");
  if (segments[0] !== "agent" || segments.length < 3 || !segments.slice(1).every((part) => KEY_SEGMENT.test(part))) return null;
  const route = parseChatRoute(chatPathForSessionKey(ref));
  return route.kind === "session" && route.sessionKey === ref ? ref : null;
}

function readWorkspace(ref: string): string | null {
  if (!isAllowedLinkHref(ref)) return null;
  const trimmed = ref.trim();
  if (LINK_REFUSED.test(trimmed) || !isWorkspaceHref(trimmed)) return null;
  const parsed = parseWorkspaceHref(trimmed);
  return parsed.workspaceId ? trimmed : null;
}

const SKILL_NAME_MAX_CHARS = 128;
const ALLOWED_OPEN_KEYS: ReadonlySet<string> = new Set(["t", "kind", "ref", "draft", "prompt", "skills"]);

function isValidOpenSkillName(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > SKILL_NAME_MAX_CHARS || value === "." || value === "..") return false;
  return !/[\\/\0\s]/.test(value) && !DRAFT_REFUSED.test(value);
}

function readOpenSkills(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const names: string[] = [];
  for (const item of raw) {
    if (!isValidOpenSkillName(item)) return null;
    if (!names.includes(item)) names.push(item);
  }
  return names.length > 0 && names.length <= APP_OPEN_MAX_SKILLS ? names : null;
}

function isPlainAgentId(ref: string): boolean {
  return AGENT_ID.test(ref) && !RESERVED_AGENT_IDS.has(ref.toLowerCase());
}

/** Resolves the install's validated default agent id from an `agents.list` payload, failing closed if absent or unlisted. */
export function resolveDefaultAgentIdFromList(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const { defaultId, agents } = payload as { defaultId?: unknown; agents?: unknown };
  if (!Array.isArray(agents)) return null;
  const validIds = new Set<string>();
  let flaggedDefault: string | null = null;
  for (const row of agents) {
    if (!row || typeof row !== "object") continue;
    const { id, isDefault } = row as { id?: unknown; isDefault?: unknown };
    if (typeof id === "string" && isPlainAgentId(id)) {
      validIds.add(id);
      if (isDefault === true && flaggedDefault === null) flaggedDefault = id;
    }
  }
  if (typeof defaultId === "string" && defaultId.length > 0) {
    return validIds.has(defaultId) ? defaultId : null;
  }
  return flaggedDefault;
}

/**
 * Resolves a `new-chat` target agent id against an `agents.list` payload:
 * - `""` resolves to the install's validated default agent id;
 * - a named ref resolves only when listed in `agents` (and a valid plain agent id).
 * Fails closed (`null`) for any unlisted, hidden, or invalid agent, or an unreadable payload.
 */
export function resolveNewChatAgentIdFromList(payload: unknown, ref: string): string | null {
  if (ref === "") return resolveDefaultAgentIdFromList(payload);
  if (!isPlainAgentId(ref)) return null;
  if (!payload || typeof payload !== "object") return null;
  const { agents } = payload as { agents?: unknown };
  if (!Array.isArray(agents)) return null;
  return agents.some((row) => (row as { id?: unknown } | null)?.id === ref) ? ref : null;
}

function readRef(kind: AppOpenKind, ref: string): string | null {
  if (kind === "chat" || kind === "session") return readSessionKey(ref);
  if (kind === "agent") return isPlainAgentId(ref) ? ref : null;
  if (kind === "new-chat") return ref === "" || isPlainAgentId(ref) ? ref : null;
  if (kind === "link") return readLink(ref);
  if (kind === "workspace") return readWorkspace(ref);
  if (kind === "inbox") return ref === "" || (isValidEntryId(ref) && !RESERVED_ENTRY_IDS.has(ref.toLowerCase())) ? ref : null;
  return JOB_ID.test(ref) && !RESERVED_JOB_IDS.has(ref.toLowerCase()) ? ref : null;
}

/** What an open message asks for, or null when it is not one this page will consider. */
export function readAppOpen(data: unknown): AppOpenAsk | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const message = data as Record<string, unknown>;
  if (message.t !== APP_PORT_KINDS.open) return null;
  const keys = Object.keys(message);
  if (!keys.every((key) => ALLOWED_OPEN_KEYS.has(key))) return null;
  const { kind, ref, draft, prompt, skills } = message;
  if (typeof kind !== "string" || !(APP_OPEN_KINDS as readonly string[]).includes(kind)) return null;
  if (typeof ref !== "string") return null;
  const hasDraft = "draft" in message;
  const hasPrompt = "prompt" in message;
  const hasSkills = "skills" in message;
  const expectedKeys = 3 + (hasDraft ? 1 : 0) + (hasPrompt ? 1 : 0) + (hasSkills ? 1 : 0);
  if (keys.length !== expectedKeys) return null;
  const openKind = kind as AppOpenKind;
  const read = readRef(openKind, ref);
  if (read === null) return null;

  if (hasDraft) {
    if (
      openKind !== "chat" ||
      hasPrompt ||
      hasSkills ||
      typeof draft !== "string" ||
      draft.length === 0 ||
      draft.length > APP_OPEN_DRAFT_MAX_CHARS ||
      DRAFT_REFUSED.test(draft)
    ) {
      return null;
    }
    return { kind: openKind, ref: read, draft };
  }

  if (hasPrompt || hasSkills) {
    if (openKind !== "new-chat" || !hasPrompt) return null;
    if (
      typeof prompt !== "string" ||
      prompt.trim().length === 0 ||
      prompt.length > APP_OPEN_PROMPT_MAX_CHARS ||
      DRAFT_REFUSED.test(prompt)
    ) {
      return null;
    }
    if (!hasSkills) return { kind: openKind, ref: read, prompt };
    const parsedSkills = readOpenSkills(skills);
    if (!parsedSkills) return null;
    return { kind: openKind, ref: read, prompt, skills: parsedSkills };
  }

  return { kind: openKind, ref: read };
}

/** Where an ask goes in the UI, once it has been allowed. */
export function appOpenPath(ask: { kind: AppPlaceKind; ref: string }): string {
  if (ask.kind === "chat" || ask.kind === "session") return chatPathForSessionKey(ask.ref);
  if (ask.kind === "new-chat") return ask.ref ? `/chat/${encodeURIComponent(ask.ref)}` : "/chat";
  if (ask.kind === "agent") return `/agents/${encodeURIComponent(ask.ref)}`;
  if (ask.kind === "inbox") return inboxPathFor({ entryId: ask.ref || null });
  return `/jobs/${encodeURIComponent(ask.ref)}`;
}

/** Whether the page may open what an ask names: the page's own connection decides. */
export type AppOpenCheck = (ask: AppOpenAsk) => Promise<boolean>;

export type PageOpenCheckOptions = {
  /**
   * Host-side permission to open non-trashed chats, sessions and jobs across projects:
   * true ONLY for Arc's own unpinned app while the host itself holds `allProjects: true`, and never for a pretend
   * project or a project's own app. Never read from the frame.
   */
  allowAllProjects?: () => boolean;
  /** Receives the validated agent id from `agents.list` for a `new-chat` ask (default for `""`, or listed named ref). */
  onResolvedAgent?: (agentId: string) => void;
};

/**
 * The checks on the page's own connection. A chat or session must be the catalogue's row for exactly that key, out of
 * the Trash and in `projectId`, the project the host holds now (a getter follows the project picker); an agent must be on
 * the agents list; a job must be there for `job.get` and linked to `projectId`. When `options.allowAllProjects?.()` is
 * true (Arc's own unpinned app while the shell is on All projects, never pretend), non-trashed chats/sessions with a
 * project and existing jobs may open across projects. A row for any other key than the one asked is no answer.
 * A link asks nothing: `readAppOpen` has already held it to `https:`, and it is in no project. Nor does the Inbox: it is
 * the person's own, read with the page's connection (see the `inbox` line above).
 */
export function pageOpenCheck(
  uiRequest: UiRequest,
  project: string | (() => string),
  options?: PageOpenCheckOptions,
): AppOpenCheck {
  return async (ask) => {
    if (ask.kind === "link" || ask.kind === "inbox") return true;
    // The project the host holds when the ask is checked: after a switch it is the new one, not the one the app opened in.
    const projectId = typeof project === "function" ? project() : project;
    const crossProject = options?.allowAllProjects?.() === true;
    if (ask.kind === "workspace") {
      // Viewer's own access AND app project fence: workspace.get must succeed for that exact id AND
      // the workspace must belong to this app's project (project defaultWorkspaceId, linked workspace, instance default,
      // or global workspace). A workspace from another project is refused.
      const { workspaceId } = parseWorkspaceHref(ask.ref);
      if (!workspaceId || !projectId) return false;
      const res = await uiRequest("workspace.get", { id: workspaceId });
      const ws = res.ok ? (res.payload as { workspace?: unknown } | undefined)?.workspace : null;
      if (!ws || typeof ws !== "object" || (ws as { id?: unknown }).id !== workspaceId) return false;
      if ((ws as { isDefault?: unknown }).isDefault === true) return true;
      const projectRes = await uiRequest("project.get", { projectId });
      const proj = projectRes.ok ? (projectRes.payload as { project?: unknown } | undefined)?.project : null;
      if (proj && typeof proj === "object" && (proj as { defaultWorkspaceId?: unknown }).defaultWorkspaceId === workspaceId) {
        return true;
      }
      const linked = await uiRequest("project.links.list", { projectId, entityType: "workspace" });
      const links = linked.ok ? (linked.payload as { links?: unknown } | undefined)?.links : null;
      if (Array.isArray(links) && links.some((link) => (link as { entityId?: unknown } | null)?.entityId === workspaceId)) {
        return true;
      }
      const listed = await uiRequest("workspace.list", {});
      const rows = listed.ok ? listed.payload : null;
      if (Array.isArray(rows)) {
        const match = rows.find((row) => (row as { id?: unknown } | null)?.id === workspaceId) as
          | { globalAccess?: unknown; isDefault?: unknown }
          | undefined;
        if (match && (match.isDefault === true || (typeof match.globalAccess === "string" && match.globalAccess.length > 0))) {
          return true;
        }
      }
      return false;
    }
    if (ask.kind === "chat" || ask.kind === "session") {
      const res = await uiRequest("session_index.get", { sessionKey: ask.ref });
      const row = res.ok ? (res.payload as { session?: unknown } | undefined)?.session : null;
      if (!row || typeof row !== "object") return false;
      const { sessionKey, trashed, projectId: rowProject } = row as { sessionKey?: unknown; trashed?: unknown; projectId?: unknown };
      if (sessionKey !== ask.ref || trashed === true) return false;
      if (rowProject === projectId) return true;
      return crossProject && typeof rowProject === "string" && rowProject.length > 0;
    }
    if (ask.kind === "agent") {
      const res = await uiRequest("agents.list", {});
      const agents = res.ok ? (res.payload as { agents?: unknown } | undefined)?.agents : null;
      return Array.isArray(agents) && agents.some((agent) => (agent as { id?: unknown } | null)?.id === ask.ref);
    }
    if (ask.kind === "new-chat") {
      const res = await uiRequest("agents.list", {});
      if (!res.ok) return false;
      const agentId = resolveNewChatAgentIdFromList(res.payload, ask.ref);
      if (!agentId) return false;
      options?.onResolvedAgent?.(agentId);
      return true;
    }
    const res = await uiRequest("job.get", { jobId: ask.ref });
    const job = res.ok ? (res.payload as { job?: unknown } | undefined)?.job : null;
    if (!job || (job as { id?: unknown }).id !== ask.ref) return false;
    if (crossProject) return true;
    // A job's project is a link, not a field of the job: the project's own list of jobs must hold it.
    const linked = await uiRequest("project.links.list", { projectId, entityType: "job" });
    const links = linked.ok ? (linked.payload as { links?: unknown } | undefined)?.links : null;
    return Array.isArray(links) && links.some((link) => (link as { entityId?: unknown } | null)?.entityId === ask.ref);
  };
}

/** One ask a second, however fast the check answers: an app cannot walk the person's main pane about. */
export const APP_OPEN_MIN_GAP_MS = 1000;

/**
 * Maximum time to wait for cross-process iframe focus (`document.activeElement === iframe`) to arrive after a real
 * click inside a sandboxed OOPIF whose `MessagePort` `{ t: "open" }` beat the parent renderer's focus update.
 */
export const APP_OPEN_FOCUS_SETTLE_MS = 100;

/**
 * Whether the page has user activation now. The person's click or key in the app's frame activates this page too (user
 * activation reaches every ancestor of the frame it happened in), and it lapses after a few seconds. A browser with no
 * `navigator.userActivation` has none to give, so nothing opens there: it fails closed.
 */
export function pageHasUserActivation(): boolean {
  return typeof navigator !== "undefined" && (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive === true;
}

/**
 * Waits briefly (up to `maxWaitMs`) for cross-process iframe focus to settle on this frame after a click whose
 * `MessagePort` message arrived before the parent's `blur` / `document.activeElement` update. Never grants focus on
 * its own: resolves `true` only if `inFrame()` actually becomes `true` within the bound.
 */
export function waitForFrameFocus(
  inFrame: () => boolean,
  maxWaitMs = APP_OPEN_FOCUS_SETTLE_MS,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (inFrame()) return Promise.resolve(true);
  if (typeof window === "undefined") return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let raf: number | null = null;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      window.removeEventListener("blur", check);
      signal?.removeEventListener("abort", onAbort);
      if (timer !== null) clearTimeout(timer);
      if (raf !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
      resolve(ok);
    };
    const check = () => {
      if (inFrame()) finish(true);
    };
    const onAbort = () => finish(false);
    window.addEventListener("blur", check);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (typeof requestAnimationFrame === "function") {
      raf = requestAnimationFrame(() => {
        raf = null;
        if (inFrame()) finish(true);
      });
    }
    timer = setTimeout(() => finish(inFrame()), maxWaitMs);
  });
}

export type AppOpenerDeps = {
  check: AppOpenCheck;
  open: (ask: AppOpenAsk) => void;
  /**
   * Whether this app's own frame has the page's focus now (`document.activeElement` is its iframe). The page's user
   * activation comes from a press anywhere in Arc, the chat's composer included, so activation alone would let a hidden
   * app act on a keystroke the person gave elsewhere (5d06abdb's review of #404, 26 Nov 2026). Required: an opener
   * with no frame to ask opens nothing.
   */
  inFrame: () => boolean;
  /**
   * Optional bounded settle wait when `active()` is true on arrival but `inFrame()` has not yet updated from an OOPIF
   * click. Must never loosen the check: `active()` and `inFrame()` are still required before and after `check`.
   */
  waitForFrame?: () => Promise<boolean>;
  /** Whether the person has a hand on the page now; the page's own user activation by default. */
  active?: () => boolean;
  now?: () => number;
};

/**
 * Opens what an app asks for when the person has a hand on the page, in this app's own frame, and the check allows it,
 * one ask at a time and at
 * most one a second: an app asking again while the first is checked, or too soon after, is ignored, so it cannot queue
 * up places to send the person or move the main pane under their hands. Activation is asked when the ask arrives and
 * again when the check answers (a check that outlasts it opens nothing, as a window would be blocked anyway). A refusal
 * and a check that gave no answer look the same to the app: nothing happens.
 */
export function createAppOpener(deps: AppOpenerDeps): (ask: AppOpenAsk) => void {
  const active = deps.active ?? pageHasUserActivation;
  const now = deps.now ?? Date.now;
  let busy = false;
  let lastTaken = Number.NEGATIVE_INFINITY;
  return (ask) => {
    // The person's press must be in this app: activation and the focus on its frame, on arrival and after the check.
    if (busy || !active() || now() - lastTaken < APP_OPEN_MIN_GAP_MS) return;
    const proceed = () => {
      if (!active() || !deps.inFrame()) return;
      busy = true;
      lastTaken = now();
      deps
        .check(ask)
        .then(
          (allowed) => {
            if (allowed && active() && deps.inFrame()) deps.open(ask);
          },
          () => undefined,
        )
        .finally(() => {
          busy = false;
        });
    };
    if (deps.inFrame()) {
      proceed();
      return;
    }
    if (!deps.waitForFrame) return;
    busy = true;
    deps.waitForFrame().then(
      (focused) => {
        busy = false;
        if (focused && active() && deps.inFrame()) proceed();
      },
      () => {
        busy = false;
      },
    );
  };
}
