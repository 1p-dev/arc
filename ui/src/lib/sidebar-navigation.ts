const NAVIGATION_SCOPE_SELECTOR = "[data-sidebar-navigation-scope]";
const CHAT_LIST_SELECTOR = "[data-sidebar-chat-list]";
const NAVIGATION_ROW_SELECTOR = "[data-sidebar-navigation-row]";
const CURRENT_ROW_SELECTOR =
  `${NAVIGATION_ROW_SELECTOR}[data-sidebar-navigation-current="true"]`;
const PENDING_ROW_SELECTOR = `${NAVIGATION_ROW_SELECTOR}[data-navigation-active]`;
const PENDING_ACTIVE_ROW_SELECTOR =
  `${NAVIGATION_ROW_SELECTOR}[data-navigation-active="true"]`;
const PARENT_ROW_SELECTOR = "[data-sidebar-navigation-parent-key]";
const PENDING_PARENT_ROW_SELECTOR = `${PARENT_ROW_SELECTOR}[data-navigation-parent-active]`;
const CHAT_TRANSCRIPT_SELECTOR = "[data-chat-transcript-region]";
const VISIBLE_MODEL_CONTROLS_SELECTOR =
  '[data-composer-model-controls][data-visible="true"]';
const MODEL_LABEL_SELECTOR = "[data-composer-model-label]";
const EFFORT_LABEL_SELECTOR = "[data-composer-effort-label]";
const CONTEXT_INDICATOR_SELECTOR = "[data-composer-context-indicator]";
const COMPOSER_ACTIVE_FRAME_SELECTOR = '[data-composer-active-frame="true"]';
const PRESERVED_COMPOSER_FRAME_SELECTOR = "[data-preserve-navigation-focus]";

type SidebarNavigationSurface = "chat" | "page";

export type SidebarChatControlsHandoff = {
  preserve: boolean;
  modelLabel: string | null;
  effortLabel: string | null;
  contextPercentage: number | null;
};

export type AnimationFrameHost = {
  requestAnimationFrame(callback: FrameRequestCallback): number;
  cancelAnimationFrame(handle: number): void;
};

export function pushSidebarChatHistoryEntry(
  navigate: (path: string) => void,
  sessionKey: string,
): void {
  navigate(`/chat/${sessionKey.split(":").join("/")}`);
}

export function preserveSidebarComposerFocusFrame(
  doc: Document = document,
): void {
  doc.querySelectorAll<HTMLElement>(COMPOSER_ACTIVE_FRAME_SELECTOR).forEach((frame) => {
    if (
      frame.contains(doc.activeElement)
      || frame.dataset.preserveNavigationFocus === "true"
    ) {
      frame.dataset.preserveNavigationFocus = "true";
    }
  });
}

function beginSidebarNavigation(
  target: HTMLElement,
  requestedSurface: SidebarNavigationSurface,
): boolean {
  const row = target.closest<HTMLElement>(NAVIGATION_ROW_SELECTOR);
  const scope = row?.closest<HTMLElement>(NAVIGATION_SCOPE_SELECTOR)
    ?? row?.closest<HTMLElement>(CHAT_LIST_SELECTOR);
  if (!row || !scope) return false;

  const current = scope.querySelector<HTMLElement>(CURRENT_ROW_SELECTOR);
  const previousPending = scope.querySelector<HTMLElement>(PENDING_ACTIVE_ROW_SELECTOR);

  if (current && current !== row) {
    current.dataset.navigationActive = "false";
  }
  if (previousPending && previousPending !== row && previousPending !== current) {
    previousPending.dataset.navigationActive = "false";
  }

  row.dataset.navigationActive = "true";
  const parentKeys = new Set(
    (row.dataset.sidebarNavigationParentKeys ?? "").split(" ").filter(Boolean),
  );
  scope.querySelectorAll<HTMLElement>(PARENT_ROW_SELECTOR).forEach((parent) => {
    const parentKey = parent.dataset.sidebarNavigationParentKey;
    const inChain = Boolean(parentKey && parentKeys.has(parentKey));
    // A group row that is its own destination (Dashboard) is the selected
    // row once it lands, so no section flag may paint over its selection.
    if (parent === row && !inChain) {
      delete parent.dataset.navigationParentActive;
      return;
    }
    parent.dataset.navigationParentActive = inChain ? "true" : "false";
  });

  const doc = target.ownerDocument;
  const surface = requestedSurface === "chat" && doc.querySelector(CHAT_TRANSCRIPT_SELECTOR)
    ? "chat"
    : "page";
  clearNavigationPendingFlags(doc);
  if (surface === "chat") {
    markChatNavigationPending(doc);
  } else {
    doc.documentElement.dataset.sidebarPageNavigationPending = "true";
  }
  return true;
}

function clearNavigationPendingFlags(doc: Document): void {
  delete doc.documentElement.dataset.sidebarChatNavigationPending;
  delete doc.documentElement.dataset.sidebarPageNavigationPending;
  delete doc.documentElement.dataset.sidebarChatControlsPreserved;
  delete doc.documentElement.dataset.sidebarChatModelLabel;
  delete doc.documentElement.dataset.sidebarChatEffortLabel;
  delete doc.documentElement.dataset.sidebarChatContextPercentage;
}

/** Hide the transcript and hold the composer's controls steady until the
 *  next chat's route commits (Layout clears the flags on the path change). */
function markChatNavigationPending(doc: Document): void {
  doc.documentElement.dataset.sidebarChatNavigationPending = "true";
  preserveSidebarComposerFocusFrame(doc);
  const visibleControls = doc.querySelector<HTMLElement>(VISIBLE_MODEL_CONTROLS_SELECTOR);
  if (visibleControls) {
    doc.documentElement.dataset.sidebarChatControlsPreserved = "true";
    const modelLabel = visibleControls
      .querySelector<HTMLElement>(MODEL_LABEL_SELECTOR)
      ?.textContent?.trim();
    const effortLabel = visibleControls
      .querySelector<HTMLElement>(EFFORT_LABEL_SELECTOR)
      ?.textContent?.trim();
    const contextPercentage = visibleControls
      .querySelector<HTMLElement>(CONTEXT_INDICATOR_SELECTOR)
      ?.dataset.contextPercentage;
    if (modelLabel) {
      doc.documentElement.dataset.sidebarChatModelLabel = modelLabel;
    }
    if (effortLabel) {
      doc.documentElement.dataset.sidebarChatEffortLabel = effortLabel;
    }
    if (contextPercentage) {
      doc.documentElement.dataset.sidebarChatContextPercentage = contextPercentage;
    }
  }
}

/**
 * A chat-to-chat move started from a surface that is not a sidebar row: the
 * avatar strip, the helpers map. The same feedback the sidebar gives (the
 * transcript hidden, the composer held steady) without a row to mark. True
 * when a transcript is on screen to hold; false on a page with no chat.
 */
export function beginChatSurfaceNavigation(doc: Document = document): boolean {
  if (!doc.querySelector(CHAT_TRANSCRIPT_SELECTOR)) return false;
  clearNavigationPendingFlags(doc);
  markChatNavigationPending(doc);
  return true;
}

export function beginSidebarChatNavigation(target: HTMLElement): boolean {
  return beginSidebarNavigation(target, "chat");
}

export function beginSidebarPageNavigation(target: HTMLElement): boolean {
  return beginSidebarNavigation(target, "page");
}

export function getSidebarChatControlsHandoff(
  doc: Document = document,
): SidebarChatControlsHandoff {
  const rawContextPercentage =
    doc.documentElement.dataset.sidebarChatContextPercentage;
  const contextPercentage = rawContextPercentage == null
    ? Number.NaN
    : Number(rawContextPercentage);
  return {
    preserve: doc.documentElement.dataset.sidebarChatControlsPreserved === "true",
    modelLabel: doc.documentElement.dataset.sidebarChatModelLabel ?? null,
    effortLabel: doc.documentElement.dataset.sidebarChatEffortLabel ?? null,
    contextPercentage: Number.isFinite(contextPercentage)
      ? contextPercentage
      : null,
  };
}

/**
 * Drop ONLY the context-percentage half of the handoff.
 *
 * `beginSidebarNavigation` copies the outgoing chat's gauge into the dataset so
 * the indicator holds steady instead of flashing empty while the next chat's
 * usage loads. That is right for chat -> chat, where a real number replaces it.
 * It is wrong for a NEW chat, which has no usage coming, so the carried number
 * would simply sit there showing the previous conversation's percentage.
 *
 * The model and effort labels are deliberately left alone: they are still a
 * truthful preview of what the new chat will use.
 */
export function clearSidebarChatContextHandoff(doc: Document = document): void {
  delete doc.documentElement.dataset.sidebarChatContextPercentage;
}

export function finishSidebarNavigation(doc: Document = document): void {
  delete doc.documentElement.dataset.sidebarChatNavigationPending;
  delete doc.documentElement.dataset.sidebarPageNavigationPending;
  delete doc.documentElement.dataset.sidebarChatControlsPreserved;
  delete doc.documentElement.dataset.sidebarChatModelLabel;
  delete doc.documentElement.dataset.sidebarChatEffortLabel;
  delete doc.documentElement.dataset.sidebarChatContextPercentage;
  doc.querySelectorAll<HTMLElement>(PENDING_ROW_SELECTOR).forEach((row) => {
    delete row.dataset.navigationActive;
  });
  doc.querySelectorAll<HTMLElement>(PENDING_PARENT_ROW_SELECTOR).forEach((row) => {
    delete row.dataset.navigationParentActive;
  });
  doc.querySelectorAll<HTMLElement>(PRESERVED_COMPOSER_FRAME_SELECTOR).forEach((frame) => {
    delete frame.dataset.preserveNavigationFocus;
  });
}

export function afterNextPaint(
  callback: () => void,
  host: AnimationFrameHost = window,
): () => void {
  let frame: number | null = host.requestAnimationFrame(() => {
    frame = host.requestAnimationFrame(() => {
      frame = null;
      callback();
    });
  });

  return () => {
    if (frame === null) return;
    host.cancelAnimationFrame(frame);
    frame = null;
  };
}
