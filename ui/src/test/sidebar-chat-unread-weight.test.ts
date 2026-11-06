/** @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import { chatRowButtonClassName } from "@/components/sidebar/recent-chats/ChatRow";

/** private-repo/1p/plans/ui-shell/ B38 and B47: an unread chat keeps its semibold title; its count pill (sidebar-chat-row-menu.test.tsx) leads it. */
describe("chat row title weight", () => {
  const base = { selectionMode: false, selectionDisabled: false, isActive: false, isUnread: false };
  it("is semibold for an unread chat", () => {
    expect(chatRowButtonClassName({ ...base, isUnread: true })).toContain("font-semibold");
  });
  it("is regular for a read chat", () => {
    const cls = chatRowButtonClassName(base);
    expect(cls).toContain("font-normal");
    expect(cls).not.toContain("font-semibold");
  });
  it("is medium for the open chat, which is never counted unread", () => {
    expect(chatRowButtonClassName({ ...base, isActive: true })).toContain("font-medium");
  });
  it("keeps unread bold in selection mode", () => {
    expect(chatRowButtonClassName({ ...base, selectionMode: true, isUnread: true })).toContain("font-semibold");
  });
});
