/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { itemFromApproval, itemFromEntry, itemFromShareRequest, splitSections, type InboxListItem } from "@/components/inbox-unified/inbox-items";
import { InboxSourcesContext, type InboxSourcesValue } from "@/components/inbox-unified/inbox-sources-context";
import type { ShareRequestView } from "@/components/sharing/share-types";
import type { PendingExecApproval } from "@/gateway/execApprovals";
import { chatOfInboxItem, useChatsNeedingYou } from "@/hooks/useChatsNeedingYou";
import { waitingRowOf } from "@/lib/inbox/inbox-model";

const gateway = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

const NOW = Date.parse("2026-12-24T10:00:00.000Z");
const LEAD = "agent:nova:aa:lead";
const HELPER = "agent:scout:subagent:helper";
/** Each chat's leads, root first. */
let leads: Record<string, string[]>;

function entry(id: string, source: Record<string, unknown>, more: Record<string, unknown> = {}): InboxListItem {
  const raw = { id, question: "Which colour?", status: "pending", expectReply: true, createdAt: new Date(NOW).toISOString(), source, ...more };
  return itemFromEntry(waitingRowOf(raw as never, NOW), NOW);
}
const question = (id: string, sessionKey: string) => entry(id, { kind: "agent", agentId: "nova", sessionKey });

function approval(request: Partial<PendingExecApproval["request"]>, expired = false): InboxListItem {
  const pending: PendingExecApproval = { id: "a1", createdAtMs: NOW, expiresAtMs: NOW + 1, request: { command: "ls", ...request } };
  return itemFromApproval(pending, expired, () => "Nova", NOW);
}

let client: QueryClient;
function mount(first: InboxListItem[] | null) {
  let items = first;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      {/* The Inbox's own split decides what needs the person, as its provider does. */}
      <InboxSourcesContext.Provider value={items && ({ needsYou: splitSections(items).needsYou } as InboxSourcesValue)}>
        {children}
      </InboxSourcesContext.Provider>
    </QueryClientProvider>
  );
  const view = renderHook(() => useChatsNeedingYou(), { wrapper });
  return {
    keys: () => [...view.result.current].sort(),
    value: () => view.result.current,
    set: (next: InboxListItem[]) => {
      items = next;
      act(() => view.rerender());
    },
  };
}

beforeEach(() => {
  client = new QueryClient();
  leads = {};
  gateway.request.mockReset();
  gateway.request.mockImplementation(async (_method: string, { sessionKey }: { sessionKey: string }) => ({
    ok: true,
    payload: { team: { leads: (leads[sessionKey] ?? []).map((key) => ({ key })) } },
  }));
});
afterEach(() => {
  cleanup();
  client.clear();
});

describe("chatOfInboxItem", () => {
  it("is the chat an agent asked from, and none for a flow or a job", () => {
    expect(chatOfInboxItem(question("q", LEAD))).toBe(LEAD);
    expect(chatOfInboxItem(entry("f", { kind: "flow", runId: "r", dispatchId: "d", stepName: "s" }, { replyTo: LEAD }))).toBeNull();
    expect(chatOfInboxItem(entry("j", { kind: "job", jobId: "j" }))).toBeNull();
    expect(chatOfInboxItem(entry("n", { kind: "agent", agentId: "system" }))).toBeNull();
  });

  it("is the chat an approval's card stands in: the lead's for a helper", () => {
    expect(chatOfInboxItem(approval({ sessionKey: LEAD }))).toBe(LEAD);
    expect(chatOfInboxItem(approval({ sessionKey: HELPER, askSessionKey: LEAD }))).toBe(LEAD);
  });

  it("is the shared chat someone asks to join", () => {
    const request = { requestId: "s", shareName: "Launch", displayName: "Ada", sessionKey: LEAD, createdAt: NOW } as ShareRequestView;
    expect(chatOfInboxItem(itemFromShareRequest(request, NOW))).toBe(LEAD);
  });
});

describe("useChatsNeedingYou", () => {
  it("holds the chat of a question, in small letters, until it is answered", () => {
    const view = mount([question("q", "agent:Nova:aa:One")]);
    expect(view.keys()).toEqual(["agent:nova:aa:one"]);
    view.set([]);
    expect(view.keys()).toEqual([]);
  });

  it("holds every chat above a helper that asks, and lets all of them go together", async () => {
    leads[HELPER] = ["agent:nova:aa:root", "agent:Nova:aa:Lead"];
    const view = mount([question("q", HELPER)]);
    // The helper's own mark doesn't wait for the read.
    expect(view.keys()).toEqual([HELPER]);
    await waitFor(() => expect(view.keys()).toEqual(["agent:nova:aa:lead", "agent:nova:aa:root", HELPER].sort()));
    view.set([]);
    expect(view.keys()).toEqual([]);
  });

  it("keeps a lead marked while another of its helpers still asks", async () => {
    const other = "agent:scout:subagent:other";
    leads[HELPER] = [LEAD];
    leads[other] = [LEAD];
    const view = mount([question("q1", HELPER), question("q2", other)]);
    await waitFor(() => expect(view.keys()).toContain(LEAD));
    view.set([question("q2", other)]);
    expect(view.keys()).toEqual([LEAD, other].sort());
  });

  it("leaves out what the Inbox only tells: a notice and an expired approval", () => {
    const notice = entry("n", { kind: "agent", agentId: "nova", sessionKey: LEAD }, { expectReply: false, inboxKind: "notice" });
    expect(mount([notice, approval({ sessionKey: LEAD }, true)]).keys()).toEqual([]);
  });

  it("marks the chat itself when its leads can't be read", async () => {
    gateway.request.mockResolvedValue({ ok: false });
    const view = mount([question("q", HELPER)]);
    await waitFor(() => expect(client.getQueryState(["chat-leads", HELPER])?.status).toBe("error"));
    expect(view.keys()).toEqual([HELPER]);
  });

  it("is the same value while the same chats wait, and reads a chat's leads once", async () => {
    leads[HELPER] = [LEAD];
    const view = mount([question("q1", HELPER)]);
    await waitFor(() => expect(view.keys()).toContain(LEAD));
    const before = view.value();
    // The Inbox's clock makes new items; a second question from the same chat changes nothing either.
    view.set([question("q2", HELPER), question("q1", HELPER)]);
    expect(view.value()).toBe(before);
    expect(gateway.request).toHaveBeenCalledTimes(1);
    expect(gateway.request).toHaveBeenCalledWith("session_team.get", expect.objectContaining({ helperLimit: 1 }));
  });

  it("is empty outside the Inbox's provider, and asks nothing", () => {
    expect(mount(null).keys()).toEqual([]);
    expect(gateway.request).not.toHaveBeenCalled();
  });
});
