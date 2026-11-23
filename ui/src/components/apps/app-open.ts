import { chatPathForSessionKey, parseChatRoute } from "@/lib/chat-routes";
import { APP_PORT_KINDS } from "./app-frame-protocol";
import type { UiRequest } from "./app-session";

/**
 * An app asking its page to open something: a chat, a session, an agent or a job (operator, 23 Nov 2026; the org
 * view's part 1). The frame sends `{ t: "open", kind, ref, draft? }` over its port, and the page opens it only when the
 * person may open it and it is in the app's own project. Anything else is ignored, with no answer, so an app learns
 * nothing about what it was not already shown.
 *
 * - Only the port carries it, and the port is the frame's alone (`app-bridge-handshake.ts`): no other window or origin
 *   can send one, and a window message of this shape is not read at all.
 * - The message is exactly `{ t, kind, ref }`, plus `draft` for a chat. A chat's or session's `ref` is a session key
 *   whose every segment is plain (no `.` or `..`, no slash, query or scheme), and its path must read back on the chat
 *   page as that same session. An agent's is an agent id, a job's a job id, each of plain characters.
 * - `draft` is plain text of at most `APP_OPEN_DRAFT_MAX_CHARS`, for a chat only: it prefills the composer and is never
 *   sent by itself. The person reads it and presses send (hard-to-undo answers, the plan's "Answer buttons").
 * - The page's OWN connection is asked, never the app's: the chat catalogue (`session_index.get`, out of the Trash
 *   and in the app's project) for a chat or session, the agents list for an agent, `job.get` for a job.
 */

export const APP_OPEN_KEY_MAX_CHARS = 512;
export const APP_OPEN_DRAFT_MAX_CHARS = 500;
export const APP_OPEN_KINDS = ["chat", "session", "agent", "job"] as const;
export type AppOpenKind = (typeof APP_OPEN_KINDS)[number];

export type AppOpenAsk = { kind: AppOpenKind; ref: string; draft?: string };

/** One segment of a session key after `agent`: starts with a letter, digit or one of `_@+-`, so never `.` or `..`. */
const KEY_SEGMENT = /^[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*$/;
/** An agent id as the runtime normalises one (`routing/session-key.ts`). */
const AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
// C0 controls but tab and line feed, DEL and the bidirectional overrides: a draft is text the person reads before sending.
// eslint-disable-next-line no-control-regex
const DRAFT_REFUSED = /[\u0000-\u0008\u000b-\u001f\u007f‪-‮⁦-⁩]/;

function readSessionKey(ref: string): string | null {
  if (ref.length > APP_OPEN_KEY_MAX_CHARS) return null;
  const segments = ref.split(":");
  if (segments[0] !== "agent" || segments.length < 3 || !segments.slice(1).every((part) => KEY_SEGMENT.test(part))) return null;
  const route = parseChatRoute(chatPathForSessionKey(ref));
  return route.kind === "session" && route.sessionKey === ref ? ref : null;
}

function readRef(kind: AppOpenKind, ref: string): string | null {
  if (kind === "chat" || kind === "session") return readSessionKey(ref);
  if (kind === "agent") return AGENT_ID.test(ref) ? ref : null;
  return JOB_ID.test(ref) ? ref : null;
}

/** What an open message asks for, or null when it is not one this page will consider. */
export function readAppOpen(data: unknown): AppOpenAsk | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const message = data as Record<string, unknown>;
  if (message.t !== APP_PORT_KINDS.open) return null;
  const keys = Object.keys(message);
  const { kind, ref, draft } = message;
  if (typeof kind !== "string" || !(APP_OPEN_KINDS as readonly string[]).includes(kind)) return null;
  if (keys.length !== (draft === undefined ? 3 : 4) || !keys.every((key) => key === "t" || key === "kind" || key === "ref" || key === "draft")) return null;
  if (typeof ref !== "string") return null;
  const openKind = kind as AppOpenKind;
  const read = readRef(openKind, ref);
  if (read === null) return null;
  if (draft === undefined) return { kind: openKind, ref: read };
  if (openKind !== "chat" || typeof draft !== "string" || draft.length === 0 || draft.length > APP_OPEN_DRAFT_MAX_CHARS || DRAFT_REFUSED.test(draft)) {
    return null;
  }
  return { kind: openKind, ref: read, draft };
}

/** Where an ask goes in the UI, once it has been allowed. */
export function appOpenPath(ask: AppOpenAsk): string {
  if (ask.kind === "chat" || ask.kind === "session") return chatPathForSessionKey(ask.ref);
  if (ask.kind === "agent") return `/agents/${encodeURIComponent(ask.ref)}`;
  return `/jobs/${encodeURIComponent(ask.ref)}`;
}

/** Whether the page may open what an ask names: the page's own connection decides. */
export type AppOpenCheck = (ask: AppOpenAsk) => Promise<boolean>;

/**
 * The checks on the page's own connection. A chat or session must be the catalogue's row for exactly that key, out of
 * the Trash and in `projectId`, the project the app was opened in; an agent must be on the agents list; a job must be
 * there for `job.get`. A row for any other key than the one asked is no answer.
 */
export function pageOpenCheck(uiRequest: UiRequest, projectId: string): AppOpenCheck {
  return async (ask) => {
    if (ask.kind === "chat" || ask.kind === "session") {
      const res = await uiRequest("session_index.get", { sessionKey: ask.ref });
      const row = res.ok ? (res.payload as { session?: unknown } | undefined)?.session : null;
      if (!row || typeof row !== "object") return false;
      const { sessionKey, trashed, projectId: rowProject } = row as { sessionKey?: unknown; trashed?: unknown; projectId?: unknown };
      return sessionKey === ask.ref && trashed !== true && rowProject === projectId;
    }
    if (ask.kind === "agent") {
      const res = await uiRequest("agents.list", {});
      const agents = res.ok ? (res.payload as { agents?: unknown } | undefined)?.agents : null;
      return Array.isArray(agents) && agents.some((agent) => (agent as { id?: unknown } | null)?.id === ask.ref);
    }
    const res = await uiRequest("job.get", { jobId: ask.ref });
    const job = res.ok ? (res.payload as { job?: unknown } | undefined)?.job : null;
    return Boolean(job) && (job as { id?: unknown }).id === ask.ref;
  };
}

/**
 * Opens what an app asks for when the check allows it, one ask at a time: an app asking again while the first is
 * checked is ignored, so it cannot queue up places to send the person. A refusal and a check that gave no answer look
 * the same to the app: nothing happens.
 */
export function createAppOpener(deps: { check: AppOpenCheck; open: (ask: AppOpenAsk) => void }): (ask: AppOpenAsk) => void {
  let busy = false;
  return (ask) => {
    if (busy) return;
    busy = true;
    deps
      .check(ask)
      .then(
        (allowed) => {
          if (allowed) deps.open(ask);
        },
        () => undefined,
      )
      .finally(() => {
        busy = false;
      });
  };
}
