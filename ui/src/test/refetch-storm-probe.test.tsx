/** @vitest-environment jsdom */

/**
 * The whole-scan audit's UI refetch storm, at mai's shape, counted per tab
 * (1 Dec 2026, slice B). One tab with what an open chat mounts: the sidebar's
 * chat list (lead view, one project), the open chat's session group three
 * times (as Index and the header do), three chat model providers (the chat,
 * the artefact workspace, the site assistant), three model chips, the picker's
 * catalogue, four model-purposes readers. One gateway answers every call after
 * 50 ms (mai's slow-call p50 is 61 ms) and counts it by method.
 *
 * Then the burst: 1,000 helper and harness-chat messages from 116 agents, none
 * of them this chat's; 12 messages of this group's own helpers and one helper
 * spawned for it; 200 top-level chat messages (150 in 30 chats of other
 * projects, 50 in 5 chats the sidebar holds); 3 pins; 6 model config writes
 * and 6 unrelated ones; 20 cooldown events. Delivered as the event stream
 * delivers them (batches of up to 200), over about 2.5 s, then 4 s to settle.
 *
 * It prints one `STORM-COUNTS` line. It runs only with STORM_PROBE=1, and
 * asserts the bounds only with STORM_PROBE_EXPECT=1, so the same file can
 * record main's counts.
 */
import { createElement, type ReactNode } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

type Listener = (event: unknown) => void;

const state = vi.hoisted(() => {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const streamListeners = new Set<(event: unknown) => void>();
  const counts: Record<string, number> = {};
  const gateway = {
    status: "connected",
    error: null,
    request: async (method: string, params: Record<string, unknown> = {}) => {
      counts[method] = (counts[method] ?? 0) + 1;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return answer(method, params);
    },
    on: (event: string, handler: (payload: unknown) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
      return () => listeners.get(event)?.delete(handler);
    },
    onStatus: () => () => undefined,
  };
  const OPEN = "agent:main:chat-open";
  const HELD = Array.from({ length: 40 }, (_, i) => `agent:main:chat-${i}`);
  function row(sessionKey: string) {
    return {
      sessionKey,
      projectId: "p1",
      agentId: "main",
      title: sessionKey,
      isPinned: false,
      pinLabel: null,
      kind: "direct",
      model: null,
      lastText: "hello",
      lastTextAt: "2026-12-01T08:00:00.000Z",
      updatedAt: "2026-12-01T08:00:00.000Z",
      createdAt: "2026-11-01T08:00:00.000Z",
    };
  }
  function answer(method: string, params: Record<string, unknown>) {
    switch (method) {
      case "sidebar.chats.list":
        return { ok: true, payload: { sessions: HELD.map(row), nextCursor: { sortAt: "x", sessionKey: "y" } } };
      case "session_index.list":
        return { ok: true, payload: { sessions: [] } };
      case "session_index.get":
      case "sidebar.chats.get":
        return { ok: true, payload: { session: row(String(params.sessionKey)) } };
      case "session_group.get":
        return {
          ok: true,
          payload: {
            rootKey: OPEN,
            activeKey: OPEN,
            members: [OPEN, `${OPEN}:subagent:h1`, `${OPEN}:subagent:h2`, `${OPEN}:subagent:h3`].map((key, depth) => ({
              key,
              agentId: "main",
              childKeys: [],
              role: depth ? "child" : "root",
              depth: depth ? 1 : 0,
            })),
          },
        };
      case "session_index.counts":
        return { ok: true, payload: { counts: {} } };
      case "routing.test":
        return { ok: true, payload: { route: { primary: { provider: "p", model: "m" } } } };
      case "models.list":
        return { ok: true, payload: { models: [] } };
      case "models.get":
        return { ok: true, payload: { model: null } };
      default:
        return { ok: true, payload: {} };
    }
  }
  return { gateway, listeners, streamListeners, counts, OPEN, HELD };
});

vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(state.gateway) };
});
vi.mock("@/gateway/orchestrationEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/orchestrationEvents")>()),
  getOrchestrationEventStream: () => ({
    subscribe: (listener: Listener) => {
      state.streamListeners.add(listener);
      return () => state.streamListeners.delete(listener);
    },
  }),
}));
vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentList: () => [],
}));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => ({ getTable: async () => ({}) }) }));

import { ChatModelProvider } from "@/contexts/ChatModelContext";
import { markModelCatalogChanged, wireModelChoiceEvents } from "@/gateway/modelCatalogRevision";
import { useModelPurposes } from "@/gateway/modelPurposesApi";
import { useConnectedModels, useSessionGroup, useSingleModelLookup } from "@/monitors/hooks";
import { useSidebarSessions } from "@/components/sidebar/recent-chats/useSidebarSessions";
import { DEFAULT_SIDEBAR_FILTER } from "@/lib/sidebarFilter";

const AGENTS = [{ id: "main" }];

function Sidebar() {
  useSidebarSessions(AGENTS, null, "p1", false, false, false, DEFAULT_SIDEBAR_FILTER, true, 0, [], false);
  return null;
}
function Group() {
  useSessionGroup(state.OPEN);
  return null;
}
function Chip({ id }: { id: string }) {
  useSingleModelLookup("p", id);
  return null;
}
function Catalogue() {
  useConnectedModels();
  return null;
}
function Purposes() {
  useModelPurposes();
  return null;
}

function Tab(): ReactNode {
  const providers = [0, 1, 2].map((i) =>
    createElement(ChatModelProvider, { key: `p${i}`, agentId: "main", children: null }),
  );
  return [
    createElement(Sidebar, { key: "s" }),
    ...[0, 1, 2].map((i) => createElement(Group, { key: `g${i}` })),
    ...providers,
    ...["m1", "m2", "m3"].map((id) => createElement(Chip, { key: id, id })),
    createElement(Catalogue, { key: "c" }),
    ...[0, 1, 2, 3].map((i) => createElement(Purposes, { key: `u${i}` })),
  ];
}

function indexEvent(entityId: string, payload: Record<string, unknown>) {
  return {
    seq: 1,
    type: "session_index.updated",
    scopeKey: "global",
    entityType: "session",
    entityId,
    createdAt: "2026-12-01T08:00:00.000Z",
    payload,
  };
}

function burstEvents(): unknown[] {
  const events: unknown[] = [];
  for (let i = 0; i < 1_000; i += 1) {
    const agent = `a${i % 116}`;
    const shape = i % 3 === 0 ? "acp" : "subagent";
    events.push(indexEvent(`agent:${agent}:${shape}:${i % 300}`, {
      action: "message",
      agentId: agent,
      leadKey: `agent:${agent}:main`,
      rootKey: `agent:${agent}:main`,
    }));
    if (i % 5 === 0) {
      const chat = i % 4 === 0 ? state.HELD[i % 5] : `agent:main:other-project-${i % 30}`;
      events.push(indexEvent(chat, { action: "message", agentId: "main", leadKey: null, rootKey: chat }));
    }
    if (i % 80 === 0) {
      events.push(indexEvent(`${state.OPEN}:subagent:h${1 + (i % 3)}`, {
        action: "message",
        agentId: "main",
        leadKey: state.OPEN,
        rootKey: state.OPEN,
      }));
    }
  }
  events.splice(500, 0, indexEvent(`${state.OPEN}:subagent:new`, {
    action: "message",
    agentId: "main",
    leadKey: state.OPEN,
    rootKey: state.OPEN,
  }));
  for (let i = 0; i < 3; i += 1) events.splice(300 * (i + 1), 0, indexEvent(state.HELD[10 + i], { action: "pin" }));
  return events;
}

function emitGateway(event: string, payload: unknown) {
  for (const handler of [...(state.listeners.get(event) ?? [])]) handler(payload);
}

const sleep = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

describe.runIf(process.env.STORM_PROBE === "1")("refetch storm at mai's shape", () => {
  it("counts each tab's calls through a scripted burst", async () => {
    const unwire = wireModelChoiceEvents(state.gateway);
    markModelCatalogChanged();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, createElement(Tab))),
    );
    await sleep(1_500);
    const atRest = { ...state.counts };
    for (const key of Object.keys(state.counts)) delete state.counts[key];

    const events = burstEvents();
    const config = [
      { reasons: ["models.providers.openai"] },
      { reasons: ["cron.jobs"] },
      { changedPaths: ["agents.defaults.models"], hot: true },
      { reasons: ["hooks.gmail"] },
      { reasons: ["catalog:flush"] },
      { changedPaths: ["ui.sidebar"], hot: true },
      { reasons: ["catalog:providers.setEnabled"] },
      { reasons: ["resources.limits"] },
      { reasons: ["auth:providers.changed"] },
      { reasons: ["browser.profiles"] },
      { reasons: ["routing.rules"] },
      { changedPaths: ["logging.level"], hot: true },
    ];
    let batch = 0;
    for (let start = 0; start < events.length; start += 200) {
      const slice = events.slice(start, start + 200);
      await act(async () => {
        for (const event of slice) for (const listener of [...state.streamListeners]) listener(event);
        for (const payload of config.slice(batch * 2, batch * 2 + 2)) emitGateway("config.changed", payload);
        for (let i = 0; i < 3; i += 1) emitGateway("cooldowns.changed", { type: "set", profileId: `acct-${batch}-${i}` });
      });
      batch += 1;
      await sleep(350);
    }
    await sleep(4_000);

    const burst = { ...state.counts };
    console.log(`STORM-COUNTS ${JSON.stringify({ events: events.length + config.length + batch * 3, atRest, burst })}`);
    unwire();
    cleanup();

    if (process.env.STORM_PROBE_EXPECT === "1") {
      // One event, one call at most per tab, only when it concerns the view.
      expect(burst["sidebar.chats.list"] ?? 0).toBeLessThanOrEqual(6);
      expect(burst["session_index.list"] ?? 0).toBeLessThanOrEqual(6);
      expect(burst["session_group.get"] ?? 0).toBeLessThanOrEqual(5);
      expect(burst["routing.test"] ?? 0).toBeLessThanOrEqual(24);
      expect(burst["models.purposes"] ?? 0).toBeLessThanOrEqual(4);
    }
  }, 60_000);
});
