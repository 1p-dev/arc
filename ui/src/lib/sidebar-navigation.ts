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
const RIGHT_PANEL_TOGGLE_SELECTOR = '[data-chat-right-panel-toggle="true"]';
const CHAT_HEADER_CONTROLS_SELECTOR = '[data-chat-header-controls="true"]';
const CHAT_CHROME_SELECTOR =
  `${RIGHT_PANEL_TOGGLE_SELECTOR}, ${CHAT_HEADER_CONTROLS_SELECTOR}`;
const PRESERVED_CHAT_CHROME_SOURCE_SELECTOR =
  '[data-sidebar-chat-chrome-source-preserved="true"]';
const PRESERVED_CHAT_CHROME_SELECTOR =
  '[data-sidebar-preserved-chat-chrome="true"]';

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

function clearPreservedChatChrome(doc: Document): void {
  doc.querySelectorAll<HTMLElement>(PRESERVED_CHAT_CHROME_SOURCE_SELECTOR)
    .forEach((element) => {
      const previousVisibility =
        element.dataset.sidebarChatChromeSourceVisibility;
      if (previousVisibility) {
        element.style.visibility = previousVisibility;
      } else {
        element.style.removeProperty("visibility");
      }
      delete element.dataset.sidebarChatChromeSourcePreserved;
      delete element.dataset.sidebarChatChromeSourceVisibility;
    });
  doc.querySelectorAll<HTMLElement>(PRESERVED_CHAT_CHROME_SELECTOR)
    .forEach((element) => element.remove());
}

function preserveChatChromeElement(
  source: HTMLElement,
  preservedAttribute: string,
): void {
  const doc = source.ownerDocument;
  const rect = source.getBoundingClientRect();
  const preserved = source.cloneNode(true) as HTMLElement;
  preserved.removeAttribute("data-chat-right-panel-toggle");
  preserved.removeAttribute("data-chat-header-controls");
  preserved.dataset.sidebarPreservedChatChrome = "true";
  preserved.setAttribute(preservedAttribute, "true");
  preserved.setAttribute("aria-hidden", "true");
  preserved.setAttribute("tabindex", "-1");
  Object.assign(preserved.style, {
    position: "fixed",
    top: `${rect.top}px`,
    right: "auto",
    bottom: "auto",
    left: `${rect.left}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    margin: "0",
    pointerEvents: "none",
    transform: "none",
    transition: "none",
    zIndex: "100",
  });
  doc.body.appendChild(preserved);
  source.dataset.sidebarChatChromeSourcePreserved = "true";
  source.dataset.sidebarChatChromeSourceVisibility = source.style.visibility;
  source.style.visibility = "hidden";
}

function preserveChatChrome(doc: Document): void {
  clearPreservedChatChrome(doc);
  const rightPanelToggle = doc.querySelector<HTMLElement>(RIGHT_PANEL_TOGGLE_SELECTOR);
  if (rightPanelToggle) {
    preserveChatChromeElement(
      rightPanelToggle,
      "data-sidebar-preserved-right-panel-toggle",
    );
  }
  const headerControls = doc.querySelector<HTMLElement>(CHAT_HEADER_CONTROLS_SELECTOR);
  if (headerControls) {
    preserveChatChromeElement(
      headerControls,
      "data-sidebar-preserved-chat-header-controls",
    );
  }
}

export function finishSidebarChatChromeHandoff(
  doc: Document = document,
): void {
  clearPreservedChatChrome(doc);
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
    parent.dataset.navigationParentActive =
      parentKey && parentKeys.has(parentKey) ? "true" : "false";
  });

  const doc = target.ownerDocument;
  const surface = requestedSurface === "chat" && doc.querySelector(CHAT_TRANSCRIPT_SELECTOR)
    ? "chat"
    : "page";
  delete doc.documentElement.dataset.sidebarChatNavigationPending;
  delete doc.documentElement.dataset.sidebarPageNavigationPending;
  delete doc.documentElement.dataset.sidebarChatControlsPreserved;
  delete doc.documentElement.dataset.sidebarChatModelLabel;
  delete doc.documentElement.dataset.sidebarChatEffortLabel;
  delete doc.documentElement.dataset.sidebarChatContextPercentage;
  if (surface === "chat") {
    doc.documentElement.dataset.sidebarChatNavigationPending = "true";
    preserveChatChrome(doc);
    doc.querySelectorAll<HTMLElement>(COMPOSER_ACTIVE_FRAME_SELECTOR).forEach((frame) => {
      frame.dataset.preserveNavigationFocus = "true";
    });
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
  } else {
    clearPreservedChatChrome(doc);
    doc.documentElement.dataset.sidebarPageNavigationPending = "true";
  }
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
  if (doc.querySelector(CHAT_CHROME_SELECTOR)) {
    clearPreservedChatChrome(doc);
  }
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
