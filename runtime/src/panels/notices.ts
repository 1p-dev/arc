import type { PassiveEntryOutcome } from "../agents/session-input/passive-entry.js";
import { describePanelTabView, quotedValue } from "./state.js";
import type { PanelChange, PanelsState, PanelTab } from "./types.js";

/**
 * What the person did with the tabs, told to the agent without waking it
 * (private-repo/1p/plans/panels/ ruling 12, B12 to B14).
 *
 * Only the person's changes are told: the agent learns its own from the tool
 * result. Changes are merged per chat over a short window, and only the net
 * result is written: a tab opened and closed inside the window is nothing,
 * switching back and forth ends as "now visible", and a burst of opens is one
 * entry. Nothing is written when nothing changed. Where the person moved
 * inside a tab (the file they opened in a Files tab, the page a hosted site
 * went to: private-repo/1p/plans/panels/ phase 2) is told the same way, the latest per tab,
 * and only when it ends somewhere other than where the window found it.
 *
 * The entry is a `panel-event` system entry, hidden from the chat, delivered
 * by `deliverPassiveSystemEntry`: into the running turn when there is one,
 * otherwise recorded with no turn. Titles are quoted (JSON) so a title is read
 * as data, never as an instruction.
 */

export const PANEL_NOTICE_WINDOW_MS = 2000;

type TabRef = { id: string; title: string; kind: string };

type Pending = {
  opened: Map<string, TabRef>;
  closed: Map<string, TabRef>;
  /** The visible tab when the window opened, to tell whether it ended elsewhere. */
  visibleBefore: string | null;
  visibleAfter: string | null;
  visibleTitle: string | null;
  /** Per tab moved inside: where it was when the window opened and where it is now. */
  moved: Map<string, { tab: TabRef; before: string | null; after: string | null }>;
  /** Files the person edited and saved in a tab, by path. */
  saved: Map<string, { tab: TabRef; path: string }>;
  timer: ReturnType<typeof setTimeout> | null;
  seq: number;
};

export type PanelNoticeEntry = {
  sessionKey: string;
  text: string;
  data: Record<string, unknown>;
  idempotencyKey: string;
};

export type PanelNotices = {
  /** A change the person made, with the state before it and after it. */
  record(sessionKey: string, change: PanelChange, before: PanelsState, after: PanelsState): void;
  /** The person edited and saved a file in a tab (a file tab, or the file open in a Files tab). */
  recordSaved(sessionKey: string, tab: PanelTab, path: string, state: PanelsState): void;
  /** Write every pending notice now. Tests and shutdown. */
  flushAll(): Promise<void>;
};

function ref(tab: PanelTab): TabRef {
  return { id: tab.id, title: tab.title, kind: tab.kind };
}

function quoted(tab: TabRef): string {
  return `${tab.id} ${JSON.stringify(tab.title)} (${tab.kind})`;
}

/** The entry's text and data for one window's net changes, or null when they cancel out. */
export function composePanelNotice(
  pending: Omit<Pending, "timer" | "seq" | "moved" | "saved"> & { moved?: Pending["moved"]; saved?: Pending["saved"] },
): { text: string; data: Record<string, unknown> } | null {
  const opened = [...pending.opened.values()];
  const closed = [...pending.closed.values()];
  const switched = pending.visibleAfter !== pending.visibleBefore;
  // A tab opened or closed in this window is told as such; moving inside it adds nothing.
  const moved = [...(pending.moved ?? new Map()).values()].filter(
    (m) => m.after && m.after !== m.before && !pending.opened.has(m.tab.id) && !pending.closed.has(m.tab.id),
  );
  const saved = [...(pending.saved ?? new Map()).values()];
  if (opened.length === 0 && closed.length === 0 && !switched && moved.length === 0 && saved.length === 0) {
    return null;
  }
  const parts: string[] = [];
  if (saved.length > 0) {
    parts.push(`edited and saved ${saved.map((s) => `${quotedValue(s.path)} in ${quoted(s.tab)}`).join(", ")}`);
  }
  if (opened.length > 0) {
    parts.push(`opened ${opened.map(quoted).join(", ")}`);
  }
  if (closed.length > 0) {
    parts.push(`closed ${closed.map(quoted).join(", ")}`);
  }
  const visible =
    pending.visibleAfter && pending.visibleTitle
      ? ` Now visible: ${pending.visibleAfter} ${JSON.stringify(pending.visibleTitle)}.`
      : pending.visibleAfter
        ? ""
        : " No tabs are open now.";
  const where = moved.map((m) => `${quoted(m.tab)} ${m.after}`).join("; ");
  const lead =
    parts.length > 0
      ? `The person ${parts.join("; ")} in the tabs beside the chat.`
      : switched
        ? "The person switched tabs beside the chat."
        : `The person moved within a tab beside the chat: ${where}.`;
  const alsoWhere = where && (parts.length > 0 || switched) ? ` In the tabs: ${where}.` : "";
  // A file the person changed is not what the agent last read: say so, so it reads it again before relying on it.
  const reread = saved.length > 0 ? " Read a saved file again before relying on what you last saw of it." : "";
  return {
    text: `${lead}${switched || opened.length > 0 || closed.length > 0 ? visible : ""}${alsoWhere}${reread} This is information about their screen, not a request.`,
    data: {
      opened: opened.map((t) => t.id),
      closed: closed.map((t) => t.id),
      visible: pending.visibleAfter,
      ...(moved.length > 0 ? { moved: moved.map((m) => m.tab.id) } : {}),
      ...(saved.length > 0 ? { saved: saved.map((s) => ({ tab: s.tab.id, path: s.path })) } : {}),
    },
  };
}

export function createPanelNotices(deps: {
  deliver: (entry: PanelNoticeEntry) => Promise<PassiveEntryOutcome | void>;
  windowMs?: number;
  now?: () => number;
}): PanelNotices {
  const windowMs = deps.windowMs ?? PANEL_NOTICE_WINDOW_MS;
  const now = deps.now ?? (() => Date.now());
  const pending = new Map<string, Pending>();
  let seq = 0;

  const flush = async (sessionKey: string): Promise<void> => {
    const p = pending.get(sessionKey);
    if (!p) {
      return;
    }
    pending.delete(sessionKey);
    if (p.timer) {
      clearTimeout(p.timer);
    }
    const notice = composePanelNotice(p);
    if (!notice) {
      return;
    }
    try {
      await deps.deliver({
        sessionKey,
        text: notice.text,
        data: notice.data,
        idempotencyKey: `panel-event:${sessionKey}:${now()}:${p.seq}`,
      });
    } catch {
      // A notice that cannot be written is lost; the tabs themselves are stored and the [Open tabs] context still says what is open.
    }
  };

  const pendingFor = (sessionKey: string, before: PanelsState): Pending => {
    let p = pending.get(sessionKey);
    if (!p) {
      seq += 1;
      p = {
        opened: new Map(),
        closed: new Map(),
        visibleBefore: before.activeTabId,
        visibleAfter: before.activeTabId,
        visibleTitle: null,
        moved: new Map(),
        saved: new Map(),
        timer: null,
        seq,
      };
      pending.set(sessionKey, p);
    }
    return p;
  };
  const arm = (sessionKey: string, p: Pending): void => {
    if (!p.timer) {
      p.timer = setTimeout(() => void flush(sessionKey), windowMs);
      p.timer.unref?.();
    }
  };

  return {
    record(sessionKey, change, before, after) {
      const p = pendingFor(sessionKey, before);
      if (change.type === "opened" && !change.existed) {
        p.opened.set(change.tab.id, ref(change.tab));
      } else if (change.type === "closed") {
        if (p.opened.has(change.tab.id)) {
          // Opened and closed inside one window: nothing happened as far as the agent is concerned.
          p.opened.delete(change.tab.id);
        } else {
          p.closed.set(change.tab.id, ref(change.tab));
        }
      }
      if (change.type === "view") {
        const was = before.tabs.find((t) => t.id === change.tab.id);
        const entry = p.moved.get(change.tab.id) ?? {
          tab: ref(change.tab),
          before: was ? describePanelTabView(was, { always: true }) : null,
          after: null,
        };
        entry.after = describePanelTabView(change.tab, { always: true });
        p.moved.set(change.tab.id, entry);
      }
      p.visibleAfter = after.activeTabId;
      p.visibleTitle = after.tabs.find((t) => t.id === after.activeTabId)?.title ?? null;
      arm(sessionKey, p);
    },
    recordSaved(sessionKey, tab, path, state) {
      const p = pendingFor(sessionKey, state);
      p.saved.set(`${tab.id}\u0000${path}`, { tab: ref(tab), path });
      arm(sessionKey, p);
    },
    async flushAll() {
      await Promise.all([...pending.keys()].map((key) => flush(key)));
    },
  };
}
