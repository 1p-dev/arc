/**
 * Real-browser harness for the server-held composer queue (T-1214): mounts the
 * real `AgentRuntimeProvider`, `Thread`, `QueuedMessagesPanel`, and `Composer`
 * over a stand-in gateway speaking `sessions.messages.open.composerQueue`,
 * `chat.queue.*`, and live `"chat.queue"` pushes. Nothing here ships; `vite`
 * serves it at `/dev-cards/gallery-server-queue.html` and `e2e/server-queue.spec.ts`
 * drives it.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import { AgentRuntimeProvider } from "../src/components/assistant-ui/AgentRuntimeProvider";
import Thread from "../src/components/assistant-ui/thread";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { Toaster } from "../src/components/ui/sonner";
import { GatewayContext } from "../src/gateway/store";
import type { GatewayClient } from "../src/gateway/client";
import type { ResponseFrame } from "../src/gateway/types";
import { agentsMonitor } from "../src/monitors/instances";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SessionProvider } from "../src/contexts/SessionContext";
import { SiteSettingsProvider } from "../src/contexts/SiteSettingsContext";
import { OperatorIdentityProvider } from "../src/contexts/OperatorIdentityContext";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { TrashActionProvider } from "../src/contexts/TrashActionContext";
import { ChatModelProvider } from "../src/contexts/ChatModelContext";
import { VoiceSettingsProvider } from "../src/contexts/VoiceSettingsContext";
import { SidebarCollapseProvider, SIDEBAR_HIDDEN_STORAGE_KEY } from "../src/contexts/SidebarCollapseContext";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import type { QueueSnapshot, ServerComposerQueueItem } from "../src/lib/server-composer-queue";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.classList.toggle("dark", theme === "dark");

try {
  localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
} catch {
  /* ignore */
}

const SESSION_KEY = "agent:main:server-queue-demo";
const RUN_ID = "run-server-queue-demo";

type Handler = (payload: unknown) => void;
type StatusHandler = (status: string, error?: string) => void;

interface ServerQueueHarnessControl {
  disconnect(): void;
  reconnect(): void;
  pushCrossDevice(text: string): void;
  log: Array<{ method: string; params: Record<string, unknown> }>;
}

function installServerQueueRuntime(gateway: GatewayClient, sessionKey: string): ServerQueueHarnessControl {
  const subs = new Map<string, Set<Handler>>();
  const statusSubs = new Set<StatusHandler>();
  const log: Array<{ method: string; params: Record<string, unknown> }> = [];
  let running = true;
  let gatewayStatus: "connected" | "disconnected" = "connected";
  const now = Date.now();

  // `?case=voice-wait` / `?case=voice-failed`: one voice note waiting while the
  // agent replies, as the running reply refused it, or as a real failure.
  // `?case=cli-other-chat` / `?case=cli-after-reply` / `?case=cli-other-chat-idle-send`:
  // command-line backend wait states (`other_chat` and `after_reply`).
  const singleCase = params.get("case");
  const runningParam = params.get("running");
  if (runningParam === "0" || runningParam === "false") {
    running = false;
  } else if (runningParam === "1" || runningParam === "true") {
    running = true;
  } else if (singleCase === "cli-other-chat") {
    running = false;
  }
  const voiceNote = (patch: Partial<ServerComposerQueueItem>): ServerComposerQueueItem => ({
    deliveryId: "del-voice-1",
    idempotencyKey: "row-voice-1",
    kind: "message",
    state: "next_turn",
    text: "This is a voice note test",
    displayText: "This is a voice note test",
    cancellable: true,
    editable: true,
    agentRead: false,
    createdAt: now - 10_000,
    updatedAt: now - 5_000,
    ...patch,
  });
  const singleItems: ServerComposerQueueItem[] | null =
    singleCase === "voice-wait"
      ? [voiceNote({ steerRejectReason: "origin_mismatch" })]
      : singleCase === "voice-failed"
        ? [voiceNote({ state: "failed", editable: false, deliveryIssue: "This voice note could not be transcribed." })]
        : singleCase === "cli-other-chat"
          ? [
              {
                deliveryId: "del-cli-delivering-1",
                idempotencyKey: "row-cli-delivering-1",
                kind: "message",
                state: "delivering",
                text: "Check the staging deployment notes first.",
                ownTurn: true,
                waitReason: "other_chat",
                cancellable: true,
                editable: false,
                agentRead: false,
                createdAt: now - 20_000,
                updatedAt: now - 10_000,
              },
              {
                deliveryId: "del-cli-queued-2",
                idempotencyKey: "row-cli-queued-2",
                kind: "message",
                state: "queued",
                text: "Include the timings in the summary.",
                ownTurn: true,
                waitReason: "other_chat",
                cancellable: true,
                editable: true,
                agentRead: false,
                createdAt: now - 8_000,
                updatedAt: now - 8_000,
              },
            ]
          : singleCase === "cli-after-reply"
            ? [
                {
                  deliveryId: "del-cli-after-1",
                  idempotencyKey: "row-cli-after-1",
                  kind: "message",
                  state: "queued",
                  text: "Follow up with the release checklist once this finishes.",
                  ownTurn: true,
                  waitReason: "after_reply",
                  cancellable: true,
                  editable: true,
                  agentRead: false,
                  createdAt: now - 8_000,
                  updatedAt: now - 8_000,
                },
              ]
            : singleCase === "cli-other-chat-idle-send"
              ? []
              : null;

  const cliWaitReason =
    singleCase === "cli-other-chat" || singleCase === "cli-other-chat-idle-send"
      ? ("other_chat" as const)
      : singleCase === "cli-after-reply"
        ? ("after_reply" as const)
        : undefined;

  let queue: QueueSnapshot = {
    sessionKey,
    paused: false,
    pauseReason: null,
    revision: 1,
    ...(cliWaitReason ? { cliWaitReason } : {}),
    items: singleItems ?? [
      {
        deliveryId: "del-read-1",
        idempotencyKey: "row-read-1",
        kind: "message",
        state: "read",
        text: "Check the staging receipts first.",
        cancellable: false,
        editable: false,
        agentRead: true,
        createdAt: now - 40_000,
        updatedAt: now - 10_000,
      },
      {
        deliveryId: "del-steer-2",
        idempotencyKey: "row-steer-2",
        kind: "message",
        state: "steered",
        text: "Also include the duplicate counts in the table.",
        cancellable: true,
        editable: false,
        agentRead: false,
        createdAt: now - 30_000,
        updatedAt: now - 5_000,
      },
      {
        deliveryId: "del-settings-3",
        idempotencyKey: "row-settings-3",
        kind: "session-settings",
        state: "queued",
        patch: { model: "anthropic/claude-sonnet-4-6" },
        cancellable: true,
        editable: false,
        agentRead: false,
        createdAt: now - 20_000,
        updatedAt: now - 20_000,
      },
      {
        deliveryId: "del-next-4",
        idempotencyKey: "row-next-4",
        kind: "message",
        state: "next_turn",
        text: "Then summarise the fix for Lumi.",
        steerRejectReason: "origin_mismatch",
        cancellable: true,
        editable: true,
        agentRead: false,
        createdAt: now - 10_000,
        updatedAt: now - 10_000,
      },
    ],
  };

  const rows =
    singleCase === "cli-other-chat-idle-send"
      ? [
          {
            role: "user",
            content: [{ type: "text", text: "Check the staging deployment notes first." }],
            timestamp: now - 15_000,
            __playerOne: { id: "u-1", seq: 1 },
          },
        ]
      : singleCase === "cli-other-chat" || singleCase === "cli-after-reply"
        ? [
            {
              role: "user",
              content: [{ type: "text", text: "Summarise the latest test run and note any regressions." }],
              timestamp: now - 60_000,
              __playerOne: { id: "u-1", seq: 1 },
            },
            {
              role: "assistant",
              content: [{ type: "text", text: "Reviewing the test output and comparing against the baseline now." }],
              timestamp: now - 50_000,
              __playerOne: { id: "a-1", seq: 2 },
            },
          ]
        : [
            {
              role: "user",
              content: [{ type: "text", text: "Can you audit the duplicate message logs on mai?" }],
              timestamp: now - 60_000,
              __playerOne: { id: "u-1", seq: 1 },
            },
            {
              role: "assistant",
              content: [{ type: "text", text: "Checking the session receipts and transcript tail now…" }],
              timestamp: now - 50_000,
              model: "claude-opus-5-5",
              provider: "anthropic",
              __playerOne: { id: "a-1", seq: 2 },
            },
          ];

  const emit = (event: string, payload: unknown) => {
    for (const cb of subs.get(event) ?? []) cb(payload);
  };
  const setStatus = (next: "connected" | "disconnected") => {
    gatewayStatus = next;
    Object.defineProperty(gateway, "status", { configurable: true, get: () => gatewayStatus });
    for (const cb of statusSubs) cb(next);
  };
  const bump = (patch: Partial<Omit<QueueSnapshot, "sessionKey" | "revision">>): QueueSnapshot => {
    queue = {
      ...queue,
      ...patch,
      revision: queue.revision + 1,
    };
    return queue;
  };
  const page = () => ({
    sessionId: "session-server-queue",
    messages: rows,
    hasMore: false,
    oldestSeq: 1,
    latestSeq: rows.length,
    totalCount: rows.length,
    lineage: "lineage-server-queue",
    throughSeq: rows.length,
    rev: `${rows.length}:${rows.length}`,
    resetRequired: false,
  });
  const activity = () => ({
    status: running ? "running" : null,
    activeRunId: running ? RUN_ID : null,
    queuedRunPending: false,
    autoContinuationPending: null,
    sessionActivity: {
      sessionKey,
      state: running ? "running" : "idle",
      active: running,
      compacting: false,
      awaitingUser: false,
      source: running ? "active_run" : "idle",
      activeRunId: running ? RUN_ID : null,
      updatedAt: Date.now(),
    },
  });

  Object.defineProperty(gateway, "status", { configurable: true, get: () => gatewayStatus });
  Object.defineProperty(gateway, "features", {
    configurable: true,
    value: {
      methods: ["sessions.messages.open", "chat.history.page", "chat.activity", "sessions.messages.subscribe"],
      events: ["chat.queue", "session.message"],
    },
  });
  gateway.on = (event: string, handler: Handler) => {
    let set = subs.get(event);
    if (!set) {
      set = new Set();
      subs.set(event, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  };
  gateway.onStatus = (handler: StatusHandler) => {
    statusSubs.add(handler);
    return () => {
      statusSubs.delete(handler);
    };
  };

  const reply = (method: string, payload: unknown): ResponseFrame => ({ type: "res", id: method, ok: true, payload });
  const original = gateway.request.bind(gateway);
  gateway.request = async (method: string, reqParams: Record<string, unknown> = {}) => {
    log.push({ method, params: reqParams });
    switch (method) {
      case "sessions.messages.open": {
        const history = page();
        return reply(method, {
          subscribed: true,
          key: sessionKey,
          history,
          watermark: history,
          activity: activity(),
          composerQueue: queue,
        });
      }
      case "chat.history.page":
        return reply(method, page());
      case "chat.activity":
        return reply(method, activity());
      case "sessions.messages.subscribe":
        return reply(method, { subscribed: true });
      case "chat.queue.list":
        return reply(method, queue);
      case "chat.queue.enqueue": {
        const id = String(reqParams.idempotencyKey ?? crypto.randomUUID());
        const item: ServerComposerQueueItem = {
          deliveryId: `del-${id}`,
          idempotencyKey: id,
          kind: "message",
          state: "queued",
          text: String(reqParams.text ?? ""),
          cancellable: true,
          editable: true,
          agentRead: false,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        const next = bump({ paused: false, pauseReason: null, items: [...queue.items, item] });
        return reply(method, { ok: true, item, queue: next });
      }
      case "chat.queue.edit": {
        const id = String(reqParams.idempotencyKey ?? "");
        const text = String(reqParams.text ?? "");
        const items = queue.items.map((item) =>
          item.idempotencyKey === id ? { ...item, text, updatedAt: Date.now() } : item,
        );
        const next = bump({ items });
        return reply(method, {
          ok: true,
          item: items.find((item) => item.idempotencyKey === id),
          queue: next,
        });
      }
      case "chat.queue.remove": {
        const id = String(reqParams.idempotencyKey ?? "");
        const target = queue.items.find((item) => item.idempotencyKey === id);
        if (target?.agentRead) {
          return reply(method, { cancelled: false, reason: "read", queue });
        }
        const next = bump({ items: queue.items.filter((item) => item.idempotencyKey !== id) });
        return reply(method, {
          cancelled: true,
          removedKind: target?.kind,
          removedPatch: target?.patch,
          queue: next,
        });
      }
      case "chat.queue.pause": {
        const next = bump({ paused: true, pauseReason: "user" });
        return reply(method, { ok: true, queue: next });
      }
      case "chat.queue.resume": {
        const retryId = typeof reqParams.idempotencyKey === "string" ? reqParams.idempotencyKey : undefined;
        if (retryId) {
          if (queue.paused) {
            return reply(method, { ok: true, queue });
          }
          const next = bump({
            items: queue.items.map((item) =>
              item.idempotencyKey === retryId && item.state === "failed"
                ? { ...item, state: "queued", deliveryIssue: undefined, attachmentAtFault: undefined }
                : item,
            ),
          });
          return reply(method, { ok: true, queue: next });
        }
        const next = bump({
          paused: false,
          pauseReason: null,
          items: queue.items.map((item) =>
            item.state === "paused" || item.state === "failed"
              ? { ...item, state: "queued", deliveryIssue: undefined, attachmentAtFault: undefined }
              : item,
          ),
        });
        return reply(method, { ok: true, queue: next });
      }
      case "chat.abort": {
        running = false;
        // Stop lets the waiting messages go next; only the panel's own Pause holds them.
        const next = bump({
          items: queue.items.map((item) =>
            item.kind === "message" && !item.agentRead
              ? { ...item, state: queue.paused ? "paused" : "queued", editable: true, cancellable: true }
              : item,
          ),
        });
        emit("sessions.changed", { sessionKey, phase: "end", runId: RUN_ID, sessionActivity: activity() });
        emit("chat.queue", next);
        return reply(method, { aborted: true, cancelled: true });
      }
      case "contacts.operator.get":
        return reply(method, {
          identity: { contactId: "contact-ada", handle: "ada", displayName: "Ada Example", name: "Ada Example" },
          teamChatDisplay: "show",
        });
      default:
        return original(method, reqParams);
    }
  };

  return {
    log,
    disconnect() {
      setStatus("disconnected");
    },
    reconnect() {
      setStatus("connected");
    },
    pushCrossDevice(text: string) {
      const id = `phone-${Date.now()}`;
      const item: ServerComposerQueueItem = {
        deliveryId: `del-${id}`,
        idempotencyKey: id,
        kind: "message",
        state: "queued",
        text,
        cancellable: true,
        editable: true,
        agentRead: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      const next = bump({ items: [...queue.items, item] });
      emit("chat.queue", next);
    },
  };
}

const gateway = createShellGateway();
const control = installServerQueueRuntime(gateway, SESSION_KEY);
(window as unknown as { __serverQueue?: ServerQueueHarnessControl }).__serverQueue = control;
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function Shell() {
  useEffect(() => {
    agentsMonitor.start(gateway);
    return () => agentsMonitor.stop();
  }, []);
  return (
    <div className="flex flex-col bg-background text-foreground overflow-clip" style={{ height: "100dvh" }}>
      <main data-sidebar-page-surface className="relative min-h-0 min-w-0 flex-1 overflow-hidden outline-none">
        <div className="page-backdrop flex h-full w-full flex-col bg-background">
          <VoiceSettingsProvider>
            <ChatModelProvider agentId="main">
              <AgentRuntimeProvider agentName="main" sessionKey={SESSION_KEY}>
                <div className="relative h-full min-h-0 min-w-0 w-full overflow-hidden">
                  <div className="flex h-full min-h-0 flex-col">
                    <Thread agentName="main" placeholder="Write to Mai..." />
                  </div>
                </div>
              </AgentRuntimeProvider>
            </ChatModelProvider>
          </VoiceSettingsProvider>
        </div>
      </main>
      <Toaster />
    </div>
  );
}

function Page() {
  return (
    <GatewayContext.Provider value={gateway}>
      <QueryClientProvider client={queryClient}>
        <SiteAssistProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={[`/chat/${encodeURIComponent(SESSION_KEY)}`]}>
              <SiteSettingsProvider>
                <OperatorIdentityProvider>
                  <ProjectProvider>
                    <SessionProvider>
                      <TrashActionProvider>
                        <HeaderSearchProvider>
                          <SidebarCollapseProvider>
                            <Shell />
                          </SidebarCollapseProvider>
                        </HeaderSearchProvider>
                      </TrashActionProvider>
                    </SessionProvider>
                  </ProjectProvider>
                </OperatorIdentityProvider>
              </SiteSettingsProvider>
            </MemoryRouter>
          </TooltipProvider>
        </SiteAssistProvider>
      </QueryClientProvider>
    </GatewayContext.Provider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Page />
  </StrictMode>,
);
