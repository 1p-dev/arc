/**
 * Answers for a real chat page over `fakeInboxGateway` (its `more`): two invented chats in the list, forty lines in
 * each, and the notification modes with their routing. Any other chat key opens with the same forty lines.
 */

const PROJECT = "00000000-0000-0000-0000-000000000000";
export const OPEN_CHAT = { id: "11111111-1111-4111-8111-111111111111", title: "Pottery studio timetable" };
export const OTHER_CHAT = { id: "22222222-2222-4222-8222-222222222222", title: "Garden plan" };
const keyOf = (chat: typeof OPEN_CHAT) => `agent:main:aa:${chat.id}`;
function chatRow(chat: typeof OPEN_CHAT) {
  const at = new Date(Date.now() - 3_600_000).toISOString();
  return {
    sessionKey: keyOf(chat), sessionId: `s-${chat.id}`, agentId: "main", projectId: PROJECT, title: chat.title, kind: "direct",
    isPinned: false, pinLabel: null, unread: false, updatedAt: at, lastTextAt: at, lastText: null,
  };
}

function history(sessionKey: string) {
  const messages = Array.from({ length: 40 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: [{ type: "text", text: `Line ${i + 1}. ${"The studio has the wheel free on Wednesday evenings. ".repeat(4)}` }],
    timestamp: Date.now() - (40 - i) * 60_000,
    __playerOne: { id: `m-${i + 1}`, seq: i + 1 },
  }));
  return {
    sessionId: `s-${sessionKey}`, messages, hasMore: false, oldestSeq: 1, latestSeq: messages.length, totalCount: messages.length,
    lineage: "lineage-1", throughSeq: messages.length, rev: `${messages.length}:1`, resetRequired: false,
  };
}

const RULE = { channels: ["in-app"], strategy: "all-at-once" };
const MODES = [["current", "Current"], ["mode_desk", "Desk"], ["mode_travel", "Travelling"], ["sleep", "Sleep"]]
  .map(([id, name]) => ({ id, name, contactId: "contact-dana", builtIn: id === "current" || id === "sleep", routing: { urgent: RULE, normal: RULE, low: RULE }, instructions: "", createdAt: "", updatedAt: "" }));

export function chatAnswers(method: string, params: Record<string, unknown>): unknown {
  switch (method) {
    case "sidebar.chats.list":
      return { sessions: params.cursor || params.folder || params.pinnedOnly ? [] : [chatRow(OPEN_CHAT), chatRow(OTHER_CHAT)], nextCursor: null, folderStats: [], folderPages: [] };
    case "sessions.messages.open": {
      const page = history(String(params.key));
      return { subscribed: true, history: page, watermark: { ...page, messages: [] }, activity: null };
    }
    case "chat.history.page":
      return history(String(params.sessionKey));
    case "chat.activity":
      return { status: null, activeRunId: null, queuedRunPending: false, autoContinuationPending: null };
    case "contacts.modes.list":
      return { contactId: "contact-dana", modes: MODES, active: { contactId: "contact-dana", modeId: "mode_desk", modeName: "Desk", setBy: { kind: "operator" }, setAt: "" } };
    case "contacts.modes.switch":
      return { active: { contactId: "contact-dana", modeId: params.modeId, modeName: "Travelling", setBy: { kind: "operator" }, setAt: "" }, previous: null, warnings: [] };
    case "notifications.channels.list":
      return { channels: [] };
    // The settings pages' provider status reads the list at once: the default {} ends in the app's crash screen.
    case "usage.status":
      return { updatedAt: Date.now(), providers: [] };
    default:
      return undefined;
  }
}
