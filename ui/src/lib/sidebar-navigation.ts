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

type SidebarNavigationSurface = "chat" | "page";

export type AnimationFrameHost = {
  requestAnimationFrame(callback: FrameRequestCallback): number;
  cancelAnimationFrame(handle: number): void;
};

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
  if (surface === "chat") {
    doc.documentElement.dataset.sidebarChatNavigationPending = "true";
  } else {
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

export function finishSidebarNavigation(doc: Document = document): void {
  delete doc.documentElement.dataset.sidebarChatNavigationPending;
  delete doc.documentElement.dataset.sidebarPageNavigationPending;
  doc.querySelectorAll<HTMLElement>(PENDING_ROW_SELECTOR).forEach((row) => {
    delete row.dataset.navigationActive;
  });
  doc.querySelectorAll<HTMLElement>(PENDING_PARENT_ROW_SELECTOR).forEach((row) => {
    delete row.dataset.navigationParentActive;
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
