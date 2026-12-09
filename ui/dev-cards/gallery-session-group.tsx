/**
 * Minimal browser harness for `useSessionGroup` + `OrchestrationEventStream`
 * (`ui/e2e/session-group-updates.spec.ts`): mounts the real `useSessionGroup`
 * hook over a stand-in gateway serving `session_group.get`, `session_index.counts`,
 * and `orchestration.events.cursor` / `orchestration.events.since`, so Playwright
 * verifies in a real browser that:
 *   1. Non-structural `session_index.updated` chatter (`message`, `append_message`,
 *      `title`, `pin`, `after_compaction`) for existing members triggers zero
 *      `session_group.get` refetches.
 *   2. Spawning a new child session (`session_start`, or a first `message` for
 *      an unknown child carrying group lineage) refetches `session_group.get`
 *      and updates the rendered group view with the new child.
 *   3. Once the new child is in the group, its subsequent `message` events
 *      trigger zero refetches.
 *
 * Nothing here ships; it sits outside the app's entry graph and is served by
 * `vite` at `/dev-cards/gallery-session-group.html`.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import type { GatewayClient } from "../src/gateway/client";
import type { OrchestrationEvent } from "../src/gateway/orchestrationEvents";
import { GatewayContext } from "../src/gateway/store";
import type { ConnectionStatus, ResponseFrame } from "../src/gateway/types";
import { useSessionGroup, type SessionGroupMemberRow } from "../src/monitors/hooks";

const ROOT_KEY = "agent:main:aa:group-root";

let seq = 0;
let lastDeliveredCursor = 0;
let sessionGroupGetCalls = 0;
const eventLog: OrchestrationEvent[] = [];

const members: SessionGroupMemberRow[] = [
  {
    key: ROOT_KEY,
    agentId: "main",
    childKeys: [],
    role: "root",
    depth: 0,
    label: "Main chat",
  },
];

const fakeGateway = {
  status: "connected" as ConnectionStatus,
  hello: { methods: ["session_group.get", "session_index.counts", "orchestration.events.cursor", "orchestration.events.since"], events: [] },
  async request(method: string, params: Record<string, unknown> = {}): Promise<ResponseFrame> {
    if (method === "session_group.get") {
      sessionGroupGetCalls += 1;
      return {
        type: "res",
        id: method,
        ok: true,
        payload: {
          rootKey: ROOT_KEY,
          activeKey: typeof params.key === "string" ? params.key : ROOT_KEY,
          members: members.map((m) => ({ ...m, childKeys: [...m.childKeys] })),
        },
      };
    }
    if (method === "session_index.counts") {
      const counts: Record<string, number> = {};
      for (const m of members) counts[m.key] = 1;
      return { type: "res", id: method, ok: true, payload: { counts } };
    }
    if (method === "orchestration.events.cursor") {
      lastDeliveredCursor = seq;
      return { type: "res", id: method, ok: true, payload: { cursor: seq } };
    }
    if (method === "orchestration.events.since") {
      const cursor = typeof params.cursor === "number" ? params.cursor : 0;
      const events = eventLog.filter((ev) => ev.seq > cursor);
      const nextCursor = events.length > 0 ? events[events.length - 1].seq : cursor;
      lastDeliveredCursor = nextCursor;
      return { type: "res", id: method, ok: true, payload: { events, nextCursor } };
    }
    return { type: "res", id: method, ok: true, payload: {} };
  },
  on() {
    return () => undefined;
  },
  onStatus() {
    return () => undefined;
  },
  connect() {},
  disconnect() {},
  retryPairing() {},
  async signedUrl(url: string) {
    return url;
  },
} as unknown as GatewayClient;

declare global {
  interface Window {
    __sessionGroupGallery: {
      addChild: (child: { key: string; agentId: string; label: string }) => void;
      pushIndexEvent: (entityId: string, payload: Record<string, unknown>) => number;
      getCallCount: () => number;
      getDeliveredCursor: () => number;
    };
  }
}

window.__sessionGroupGallery = {
  addChild({ key, agentId, label }) {
    if (!members[0].childKeys.includes(key)) {
      members[0].childKeys.push(key);
    }
    if (!members.some((m) => m.key === key)) {
      members.push({
        key,
        agentId,
        parentKey: ROOT_KEY,
        childKeys: [],
        role: "child",
        depth: 1,
        label,
        status: "running",
      });
    }
  },
  pushIndexEvent(entityId, payload) {
    seq += 1;
    eventLog.push({
      seq,
      type: "session_index.updated",
      scopeKey: "session_index",
      entityType: "session_index",
      entityId,
      createdAt: new Date().toISOString(),
      payload,
    });
    return seq;
  },
  getCallCount() {
    return sessionGroupGetCalls;
  },
  getDeliveredCursor() {
    return lastDeliveredCursor;
  },
};

function SessionGroupView() {
  const group = useSessionGroup(ROOT_KEY);
  const participatingAgents = new Set<string>(["main"]);
  for (const member of group?.members ?? []) {
    if (member.agentId) participatingAgents.add(member.agentId);
  }
  const children = (group?.members ?? []).filter((member) => member.parentKey === (group?.activeKey ?? ROOT_KEY));

  return (
    <main className="p-6 space-y-4 font-sans" data-testid="session-group-view">
      <div data-testid="member-count">{group ? group.members.length : 0}</div>
      <div data-testid="agent-count">{participatingAgents.size}</div>
      <div data-testid="child-count">{children.length}</div>
      <ul data-testid="member-list">
        {(group?.members ?? []).map((member) => (
          <li key={member.key} data-testid={`member-${member.key}`}>
            {member.label ?? member.key} ({member.agentId})
          </li>
        ))}
      </ul>
    </main>
  );
}

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <GatewayContext.Provider value={fakeGateway}>
        <SessionGroupView />
      </GatewayContext.Provider>
    </QueryClientProvider>
  </StrictMode>,
);
