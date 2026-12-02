import type { OperatorRequest } from "@/gateway/jobsApi";

export type InboxItemKind = "question" | "notice" | "approval" | "action";

export type InboxListPresetId = "all" | "questions" | "notices" | "flows" | "agents";

export type InboxListPreset = {
  readonly id: InboxListPresetId | string;
  readonly label: string;
  readonly facetTag?: string;
  readonly emptyPendingText: string;
  readonly emptyHistoryText: string;
};

/**
 * Named inbox filter presets matching the server's `INBOX_LIST_PRESETS`
 * (`runtime/src/channels/operator/inbox-query.ts`).
 * Extensible via `extraPresets` (e.g. Step 5's `Waiting on others` / `recipient:other`).
 */
export const INBOX_LIST_PRESETS: readonly InboxListPreset[] = [
  {
    id: "all",
    label: "All",
    emptyPendingText: "No alerts",
    emptyHistoryText: "No alerts yet",
  },
  {
    id: "questions",
    label: "Questions",
    facetTag: "kind:question",
    emptyPendingText: "No questions waiting right now",
    emptyHistoryText: "No questions in history yet",
  },
  {
    id: "notices",
    label: "Notices",
    facetTag: "kind:notice",
    emptyPendingText: "No notices right now",
    emptyHistoryText: "No notices in history yet",
  },
  {
    id: "flows",
    label: "From flows",
    facetTag: "source:flow",
    emptyPendingText: "No flow items right now",
    emptyHistoryText: "No flow items in history yet",
  },
  {
    id: "agents",
    label: "From agents",
    facetTag: "source:agent",
    emptyPendingText: "No agent items right now",
    emptyHistoryText: "No agent items in history yet",
  },
];

/**
 * Canonical classification of an inbox item: trusts server-provided `inboxKind`,
 * falling back to the exact same rule as `classifyInboxItem` for legacy/mocked rows.
 */
export function classifyClientInboxItem(
  request: Pick<OperatorRequest, "inboxKind" | "action" | "expectReply" | "tags">,
): InboxItemKind {
  if (
    request.inboxKind === "question" ||
    request.inboxKind === "notice" ||
    request.inboxKind === "approval" ||
    request.inboxKind === "action"
  ) {
    return request.inboxKind;
  }
  if (request.action) {
    return "action";
  }
  if (request.tags?.includes("kind:approval")) {
    return "approval";
  }
  if (
    request.expectReply === false ||
    request.tags?.includes("kind:notice") ||
    request.tags?.includes("kind:test")
  ) {
    return "notice";
  }
  return "question";
}

/** Client-side preset match fallback used only when a test mocks `useOperatorRequests` without server filtering. */
export function matchesInboxPresetFallback(
  request: Pick<OperatorRequest, "inboxKind" | "action" | "expectReply" | "tags" | "source">,
  preset: string,
): boolean {
  if (preset === "all") return true;
  if (preset === "questions") {
    return request.tags ? request.tags.includes("kind:question") : classifyClientInboxItem(request) === "question";
  }
  if (preset === "notices") {
    return request.tags ? request.tags.includes("kind:notice") : classifyClientInboxItem(request) === "notice";
  }
  if (preset === "flows") {
    return request.tags ? request.tags.includes("source:flow") : request.source?.kind === "flow";
  }
  if (preset === "agents") {
    return request.tags ? request.tags.includes("source:agent") : request.source?.kind === "agent";
  }
  return request.tags?.includes(preset) ?? false;
}

export function emptyTextForInboxPreset(
  presetId: string,
  mode: "pending" | "history",
  presets: readonly InboxListPreset[] = INBOX_LIST_PRESETS,
): string {
  const found = presets.find((p) => p.id === presetId);
  if (!found) {
    return mode === "history" ? "No matching items yet" : "No matching items right now";
  }
  return mode === "history" ? found.emptyHistoryText : found.emptyPendingText;
}

export function inboxKindLabel(kind: InboxItemKind): string {
  switch (kind) {
    case "question":
      return "Question";
    case "notice":
      return "Notice";
    case "approval":
      return "Approval";
    case "action":
      return "Action";
  }
}
