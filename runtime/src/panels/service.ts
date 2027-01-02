import { deliverPassiveSystemEntry } from "../agents/session-input/passive-entry.js";
import { appTabForUrl } from "./app-source.js";
import { cardBelongsToSession } from "./card-owner.js";
import { emitPanelsChanged } from "./events.js";
import { createPanelNotices, type PanelNotices } from "./notices.js";
import {
  isPanelTabKind,
  parsePanelSource,
  resolvePanelSource,
  type PanelOpener,
  type PanelSourceDeps,
  type ParsedPanelSource,
} from "./sources.js";
import {
  closePanelTab,
  focusPanelTab,
  openPanelTab,
  savePanelView,
  updatePanelTab,
  type PanelRefusal,
  type PanelResult,
} from "./state.js";
import { readPanels, writePanels } from "./store.js";
import { resolveTodoTab } from "./todo-source.js";
import {
  PANEL_TAB_KINDS,
  type PanelChange,
  type PanelsState,
  type PanelTabKind,
  type PanelTodoSource,
} from "./types.js";

/**
 * The one writer of a chat's tabs (private-repo/1p/plans/panels/ B1). The agent's `panels`
 * tool and the browser's `panels.*` RPCs both come here, so the rules are the
 * same whoever asks:
 *
 * 1. the source is checked for the opener (`sources.ts`), which may await
 *    (a workspace lookup, an embedding probe);
 * 2. the state is read, changed by a pure transition (`state.ts`) and written,
 *    in one synchronous step, so two changes never interleave;
 * 3. the change is published (`panels.changed`), and a change the person made
 *    is told to the agent silently (`notices.ts`).
 */

export type PanelsServiceResult = { ok: true; state: PanelsState; change: PanelChange } | PanelRefusal;

export type PanelsService = {
  get(sessionKey: string): { exists: boolean; state: PanelsState };
  open(params: {
    sessionKey: string;
    kind: unknown;
    title: unknown;
    source: Record<string, unknown>;
    opener: PanelOpener;
    focus?: boolean;
    fresh?: boolean;
  }): Promise<PanelsServiceResult>;
  /** The person edited and saved a file shown in a tab; the agent is told silently. */
  fileSaved(params: { sessionKey: string; tabId: unknown; path: unknown }): PanelsServiceResult;
  focus(params: { sessionKey: string; tabId: unknown; opener: PanelOpener }): PanelsServiceResult;
  update(params: {
    sessionKey: string;
    tabId: unknown;
    title?: unknown;
    source?: Record<string, unknown>;
    reload?: boolean;
    opener: PanelOpener;
  }): Promise<PanelsServiceResult>;
  close(params: { sessionKey: string; tabId: unknown; opener: PanelOpener }): PanelsServiceResult;
  saveView(params: { sessionKey: string; tabId: unknown; view: unknown }): PanelsServiceResult;
  notices: PanelNotices;
};

function refuse(code: string, message: string): PanelRefusal {
  return { ok: false, code, message };
}

const NO_CHAT = refuse("no_chat", "This conversation has no chat row to hold tabs; tabs open in web chats only.");

export function createPanelsService(
  deps: { now?: () => number; notices?: PanelNotices; sources?: PanelSourceDeps } = {},
): PanelsService {
  const now = deps.now ?? (() => Date.now());
  const notices =
    deps.notices ??
    createPanelNotices({
      deliver: (entry) =>
        deliverPassiveSystemEntry({
          sessionKey: entry.sessionKey,
          type: "panel-event",
          text: entry.text,
          data: entry.data,
          idempotencyKey: entry.idempotencyKey,
        }),
    });

  /** Read, apply, write and publish, synchronously. */
  const commit = (
    sessionKey: string,
    opener: PanelOpener,
    apply: (state: PanelsState) => PanelResult,
  ): PanelsServiceResult => {
    const stored = readPanels(sessionKey, now());
    if (!stored.exists) {
      return NO_CHAT;
    }
    const result = apply(stored.state);
    if (!result.ok) {
      return result;
    }
    if (!writePanels(sessionKey, result.state)) {
      return NO_CHAT;
    }
    emitPanelsChanged({ sessionKey, rev: result.state.rev });
    if (opener.actor === "operator" && result.change.type !== "updated") {
      notices.record(sessionKey, result.change, stored.state, result.state);
    }
    return result;
  };

  const checkedSource = async (
    kind: PanelTabKind,
    raw: Record<string, unknown>,
    opener: PanelOpener,
    sessionKey: string,
    extraDeps?: Partial<PanelSourceDeps>,
  ): Promise<ParsedPanelSource> => {
    const parsed = parsePanelSource(kind, raw);
    if (!parsed.ok) {
      return parsed;
    }
    // A card tab shows only a card this chat showed: another chat's card is not this chat's to draw or answer.
    if (kind === "card" && !cardBelongsToSession((parsed.source as { uiId: string }).uiId, sessionKey)) {
      return refuse(
        "unknown_card",
        "No card with that uiId was shown in this chat. Use the uiId ui_show returned here.",
      );
    }
    if (kind === "todo") {
      return resolveTodoTab(parsed.source as PanelTodoSource, sessionKey, opener.actor);
    }
    const sourceDeps = extraDeps ? { ...deps.sources, ...extraDeps } : deps.sources;
    return resolvePanelSource(kind, parsed.source, opener, sourceDeps);
  };

  return {
    get(sessionKey) {
      return readPanels(sessionKey, now());
    },

    async open({ sessionKey, kind: askedKind, title, source: askedSource, opener, focus, fresh }) {
      if (!isPanelTabKind(askedKind)) {
        return refuse("invalid_kind", `kind must be one of: ${PANEL_TAB_KINDS.join(", ")}.`);
      }
      // An Arc app's own page asked for as a URL tab opens as that app's tab: the page cannot be framed (`appTabForUrl`).
      const asApp = askedKind === "url" ? appTabForUrl(askedSource.url) : null;
      const kind: PanelTabKind = asApp ? "app" : askedKind;
      const source = asApp ? { ...asApp } : askedSource;
      const exactApp = asApp ? { chatProjectId: null } : undefined;
      const checked = await checkedSource(kind, source, opener, sessionKey, exactApp);
      if (!checked.ok) {
        return checked;
      }
      return commit(sessionKey, opener, (state) =>
        openPanelTab(state, { kind, title, source: checked.source, actor: opener.actor, now: now(), focus, fresh }),
      );
    },

    focus({ sessionKey, tabId, opener }) {
      return commit(sessionKey, opener, (state) => focusPanelTab(state, tabId));
    },

    async update({ sessionKey, tabId, title, source, reload, opener }) {
      let checkedSourceValue: ParsedPanelSource | null = null;
      if (source) {
        const current = readPanels(sessionKey, now()).state.tabs.find((t) => t.id === tabId);
        if (current) {
          checkedSourceValue = await checkedSource(current.kind, source, opener, sessionKey);
          if (!checkedSourceValue.ok) {
            return checkedSourceValue;
          }
        }
      }
      return commit(sessionKey, opener, (state) =>
        updatePanelTab(state, tabId, {
          ...(title !== undefined ? { title } : {}),
          ...(checkedSourceValue?.ok ? { source: checkedSourceValue.source } : {}),
          ...(reload ? { reloadAt: now() } : {}),
        }),
      );
    },

    close({ sessionKey, tabId, opener }) {
      return commit(sessionKey, opener, (state) => closePanelTab(state, tabId));
    },

    fileSaved({ sessionKey, tabId, path }) {
      const stored = readPanels(sessionKey, now());
      if (!stored.exists) {
        return NO_CHAT;
      }
      const tab = stored.state.tabs.find((t) => t.id === tabId);
      if (!tab || (tab.kind !== "file" && tab.kind !== "folder")) {
        return refuse("unknown_tab", "No file or Files tab with that id is open.");
      }
      if (typeof path !== "string" || !path || path.length > 1024 || /\p{Cc}/u.test(path)) {
        return refuse("invalid_path", "path must be the saved file's path in the workspace.");
      }
      notices.recordSaved(sessionKey, tab, path, stored.state);
      return { ok: true, state: stored.state, change: { type: "view", tab } };
    },

    saveView({ sessionKey, tabId, view }) {
      return commit(sessionKey, { actor: "operator" }, (state) => savePanelView(state, tabId, view));
    },

    notices,
  };
}

let defaultService: PanelsService | null = null;

/** The runtime's panels service, made on first use. */
export function getPanelsService(): PanelsService {
  defaultService ??= createPanelsService();
  return defaultService;
}

/** Tests only. */
export function setPanelsServiceForTests(service: PanelsService | null): void {
  defaultService = service;
}
