import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page, type TestInfo, type WebSocketRoute } from "@playwright/test";

/**
 * A new chat starts at the top of the viewport and only scrolls once its content reaches the bottom:
 * 1. a chat started from "Things to try": the first message starts at the top and stays within 2 px frame by frame
 *    before, during and after the answer starts;
 * 2. an ordinary new chat with a typed first message: the same;
 * 3. a long answer: nothing moves while the content fits in the window, then the end is followed once it overflows;
 * 4. a reload of that short chat: the messages stand at the top;
 * 5. a long chat with older history opens at its end, and a chat whose opening page is short with older drawable rows
 *    opens without a gap or a jump when the older page lands;
 * 6. leaving a new chat from "Things to try" while its first answer is still running and returning within two minutes:
 *    the first message stands at the top from its first frame on, within 2 px.
 *
 * The gateway socket is answered in the browser (page.routeWebSocket); it runs on the dev server, no build or runtime.
 */

const WS = "ws://127.0.0.1:18789/";
const PROJECT = "00000000-0000-0000-0000-000000000000";
const SHOTS_DIR = process.env.SHOTS_DIR ?? "";

const METHODS = readFileSync(fileURLToPath(new URL("../../docs/technical/reference/rpc-methods.md", import.meta.url)), "utf8")
  .match(/`[a-z_]+\.[a-zA-Z_.]+`/g)!
  .map((m) => m.slice(1, -1));

const LONG_CHAT_KEY = "agent:main:aa:33333333-3333-4333-8333-333333333333";
const SHORT_TAIL_LONG_CHAT_KEY = "agent:main:aa:44444444-4444-4444-8444-444444444444";
const SHORT_REPLY = "Sure — let's pick a clean layout and build it step by step.";
const LONG_PARAGRAPHS = Array.from(
  { length: 24 },
  (_, i) =>
    `Section ${i + 1}: verify the staging configuration, confirm every background worker drains cleanly, check error budgets across all services, and record the sign-off before proceeding to the next rollout stage.`,
);
const SHORT_TAIL_LATEST = "The latest reply sits right above the composer with no gap.";

type Theme = "light" | "dark";
type Row = Record<string, unknown>;
type HiddenFrame = {
  t: number;
  reason: "no-viewport" | "hidden";
};

type FrameSample = {
  t: number;
  path: string;
  firstId: string | null;
  firstTop: number | null;
  promptCount: number;
  firstOptimistic: boolean;
  firstSaved: boolean;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  msgCount: number;
  mtAuto: boolean;
};

async function saveShot(page: Page, testInfo: TestInfo, name: string) {
  await page.screenshot({ path: testInfo.outputPath(`${name}.png`) });
  if (SHOTS_DIR) {
    mkdirSync(SHOTS_DIR, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS_DIR, `${name}.png`) });
  }
}

function buildLongChatRows(): Row[] {
  const start = Date.now() - 3 * 60 * 60_000;
  return Array.from({ length: 80 }, (_, i) => {
    const seq = i + 1;
    return {
      role: i % 2 === 0 ? "user" : "assistant",
      content: [
        {
          type: "text",
          text:
            seq === 80
              ? "Final message in the long chat history."
              : `Turn ${seq}: reviewing the quarterly operations checklist and rollout milestones for this release.`,
        },
      ],
      ...(i % 2 === 1 ? { stopReason: "stop" } : {}),
      timestamp: start + seq * 60_000,
      __playerOne: { id: `long-${seq}`, seq },
    };
  });
}

function buildShortTailLongChatRows(): Row[] {
  const start = Date.now() - 6 * 60 * 60_000;
  const out: Row[] = [];
  let seq = 0;
  for (let turn = 0; turn < 35; turn += 1) {
    seq += 1;
    out.push({
      role: "user",
      content: `Earlier turn ${turn + 1}: where does the release stand?`,
      timestamp: start + seq * 60_000,
      __playerOne: { id: `st-${seq}`, seq },
    });
    seq += 1;
    out.push({
      role: "assistant",
      content: [{ type: "text", text: `Earlier reply ${turn + 1}: all builds are green and waiting on final sign-off.` }],
      stopReason: "stop",
      timestamp: start + seq * 60_000,
      __playerOne: { id: `st-${seq}`, seq },
    });
  }
  // 49 suppressed system rows that draw nothing, followed by one visible latest reply.
  for (let i = 0; i < 49; i += 1) {
    seq += 1;
    out.push({
      role: "user",
      content: `[system] sidekick-mode-changed ${seq}`,
      provenance: { kind: "internal_system" },
      playerOneSystem: { type: "sidekick-mode-changed", severity: "info", forwardToModel: false, data: { nodeId: "node-1", mode: "observe" } },
      timestamp: start + seq * 60_000,
      __playerOne: { id: `st-${seq}`, seq },
    });
  }
  seq += 1;
  out.push({
    role: "assistant",
    content: [{ type: "text", text: SHORT_TAIL_LATEST }],
    stopReason: "stop",
    timestamp: start + seq * 60_000,
    __playerOne: { id: `st-${seq}`, seq },
  });
  return out;
}

function createFakeChatGateway(
  page: Page,
  {
    theme = "light",
    replyMode = "short",
    includeOtherChatInSidebar = false,
    holdUserEcho = false,
  }: { theme?: Theme; replyMode?: "short" | "long" | "slow"; includeOtherChatInSidebar?: boolean; holdUserEcho?: boolean } = {},
) {
  let socket: WebSocketRoute | null = null;
  let seqCounter = 0;
  let runSeq = 0;
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const sessions = new Map<string, { rows: Row[]; latestSeq: number; lineage: string }>();
  let pendingUserEcho: (() => void) | null = null;
  let echoReleased = false;
  let pendingLongReply: (() => void) | null = null;
  let longReplyStarted = false;

  const longRows = buildLongChatRows();
  sessions.set(LONG_CHAT_KEY, { rows: longRows, latestSeq: 80, lineage: "lin-long" });
  const shortTailRows = buildShortTailLongChatRows();
  sessions.set(SHORT_TAIL_LONG_CHAT_KEY, { rows: shortTailRows, latestSeq: shortTailRows.length, lineage: "lin-short-tail" });

  const seqOf = (r: Row) => (r.__playerOne as { seq: number }).seq;

  const push = (event: string, payload: unknown) => {
    socket?.send(JSON.stringify({ type: "event", event, payload, seq: ++seqCounter }));
  };

  const pageFor = (sessionKey: string, params: Record<string, unknown>) => {
    const store = sessions.get(sessionKey);
    if (!store) return null;
    const isShortTail = sessionKey === SHORT_TAIL_LONG_CHAT_KEY;
    const defaultLimit = isShortTail ? 50 : 40;
    const limit = typeof params.limit === "number" ? Math.min(params.limit, defaultLimit) : defaultLimit;
    const before = typeof params.before === "number" ? params.before : null;
    const after = typeof params.after === "number" ? params.after : null;
    if (after != null) {
      const newer = store.rows.filter((r) => seqOf(r) > after);
      return {
        sessionId: `s-${sessionKey}`,
        messages: newer,
        hasMore: false,
        oldestSeq: newer.length ? seqOf(newer[0]) : null,
        latestSeq: store.latestSeq,
        totalCount: store.latestSeq,
        lineage: store.lineage,
        throughSeq: store.latestSeq,
        rev: `${store.latestSeq}:${store.rows.length}`,
        resetRequired: false,
      };
    }
    const pool = before != null ? store.rows.filter((r) => seqOf(r) < before) : store.rows;
    const selected = pool.slice(-limit);
    const first = selected.length ? seqOf(selected[0]) : null;
    const hasEarlierRenderable = first != null && pool.some((r) => seqOf(r) < first);
    return {
      sessionId: `s-${sessionKey}`,
      messages: selected,
      hasMore: hasEarlierRenderable,
      oldestSeq: first,
      latestSeq: store.latestSeq,
      totalCount: store.latestSeq,
      lineage: store.lineage,
      throughSeq: store.latestSeq,
      rev: `${store.latestSeq}:${store.rows.length}`,
      resetRequired: false,
    };
  };

  const startSend = (params: Record<string, unknown>) => {
    const sessionKey = String(params.sessionKey ?? "");
    const message = String(params.message ?? "");
    const idempotencyKey = typeof params.idempotencyKey === "string" ? params.idempotencyKey : undefined;
    const runId = `run-${++runSeq}`;
    let agentEventSeq = 0;
    const pushAgent = (stream: "lifecycle" | "assistant", data: Record<string, unknown>) => {
      push("agent", { runId, sessionKey, seq: ++agentEventSeq, ts: Date.now(), stream, data });
    };

    const emitShortOrSlowReply = () => {
      const deltaAt = replyMode === "slow" ? 1_400 : 150;
      const finalAt = replyMode === "slow" ? 1_900 : 360;
      timers.push(
        setTimeout(() => {
          pushAgent("assistant", { text: SHORT_REPLY, delta: SHORT_REPLY });
        }, deltaAt),
      );
      timers.push(
        setTimeout(() => {
          const cur = sessions.get(sessionKey)!;
          const aSeq = cur.latestSeq + 1;
          const aId = `msg-a-${aSeq}`;
          const aTs = Date.now();
          const aRow: Row = {
            role: "assistant",
            content: [{ type: "text", text: SHORT_REPLY }],
            stopReason: "stop",
            model: "claude-sonnet-4-5",
            provider: "anthropic",
            timestamp: aTs,
            __playerOne: { id: aId, seq: aSeq, ts: aTs },
          };
          cur.rows.push(aRow);
          cur.latestSeq = aSeq;
          push("session.message", { sessionKey, messageId: aId, messageSeq: aSeq, message: aRow });
          pushAgent("lifecycle", { phase: "end", endedAt: Date.now() });
        }, finalAt),
      );
    };

    const emitLongReply = () => {
      // Stream 24 paragraphs incrementally so the answer begins short (above the bottom) and then overflows.
      let built = "";
      LONG_PARAGRAPHS.forEach((para, idx) => {
        timers.push(
          setTimeout(() => {
            built = built ? `${built}\n\n${para}` : para;
            pushAgent("assistant", { text: built, delta: para });
          }, idx * 55),
        );
      });
      timers.push(
        setTimeout(() => {
          const cur = sessions.get(sessionKey)!;
          const aSeq = cur.latestSeq + 1;
          const aId = `msg-a-${aSeq}`;
          const aTs = Date.now();
          const fullText = LONG_PARAGRAPHS.join("\n\n");
          const aRow: Row = {
            role: "assistant",
            content: [{ type: "text", text: fullText }],
            stopReason: "stop",
            model: "claude-sonnet-4-5",
            provider: "anthropic",
            timestamp: aTs,
            __playerOne: { id: aId, seq: aSeq, ts: aTs },
          };
          cur.rows.push(aRow);
          cur.latestSeq = aSeq;
          push("session.message", { sessionKey, messageId: aId, messageSeq: aSeq, message: aRow });
          pushAgent("lifecycle", { phase: "end", endedAt: Date.now() });
        }, LONG_PARAGRAPHS.length * 55 + 120),
      );
    };

    const emitUserEcho = () => {
      // A brand-new transcript opens with suppressed markers (model, effort, skills) at seqs 1..3, so the first
      // visible user message carries seq 4 and the clientMessageId the runtime stamps on saved user rows.
      let store = sessions.get(sessionKey);
      if (!store) {
        store = { rows: [], latestSeq: 3, lineage: `lin-${runSeq}` };
        sessions.set(sessionKey, store);
      }
      const userSeq = store.latestSeq + 1;
      const userMsgId = `msg-u-${userSeq}`;
      const userTs = Date.now();
      const userRow: Row = {
        role: "user",
        content: [{ type: "text", text: message }],
        timestamp: userTs,
        __playerOne: {
          id: userMsgId,
          seq: userSeq,
          ts: userTs,
          turnNo: 1,
          ...(idempotencyKey ? { clientMessageId: idempotencyKey } : {}),
        },
      };
      store.rows.push(userRow);
      store.latestSeq = userSeq;
      pushAgent("lifecycle", { phase: "start", startedAt: Date.now() });
      push("session.message", { sessionKey, messageId: userMsgId, messageSeq: userSeq, message: userRow });
      if (replyMode === "short" || replyMode === "slow") {
        emitShortOrSlowReply();
      } else if (longReplyStarted) {
        emitLongReply();
      } else {
        pendingLongReply = emitLongReply;
      }
    };

    if (holdUserEcho && !echoReleased) {
      pendingUserEcho = emitUserEcho;
    } else if (holdUserEcho) {
      emitUserEcho();
    } else {
      timers.push(setTimeout(emitUserEcho, 90));
    }

    return { runId, status: "accepted", acceptedAt: Date.now() };
  };

  const answer = (method: string, params: Record<string, unknown>): { ok: boolean; payload?: unknown; error?: unknown; delayMs?: number } => {
    switch (method) {
      case "onboard.status":
        return { ok: true, payload: { hasCredentials: true, providers: [{ id: "anthropic", hasKey: true }], accountOrder: {} } };
      case "onboarding.status":
        return { ok: true, payload: { onboarded: true } };
      case "models.list":
        return { ok: true, payload: { models: [{ id: "claude-sonnet-4-5", provider: "anthropic", name: "Claude Sonnet" }] } };
      case "models.purposes":
        return { ok: true, payload: { revision: 1, purposes: {} } };
      case "agents.list":
        return { ok: true, payload: { agents: [{ id: "main", name: "Assistant", isDefault: true, identity: { name: "Assistant" } }], defaultId: "main" } };
      case "agents.profiles":
        return { ok: true, payload: { profiles: [] } };
      case "agent-tags.bulk":
        return { ok: true, payload: { agentTags: {} } };
      case "agent.sandbox.list":
        return { ok: true, payload: { sandboxed: [] } };
      case "project.list":
        return { ok: true, payload: { projects: [{ id: PROJECT, name: "Workspace" }], pinnedProjectIds: [] } };
      case "project.members.list":
        return { ok: true, payload: { entityIds: ["main"], linkedEntityIds: ["main"] } };
      case "contacts.operator.get":
        return { ok: true, payload: { identity: { contactId: "contact-operator", handle: "operator", displayName: "Operator", name: "Operator", description: "Operator" } } };
      case "site.settings.get":
        return { ok: true, payload: { settings: { siteName: "Arc", siteDescription: "AI agent orchestration platform" } } };
      case "ui.prefs.get":
        return {
          ok: true,
          payload: {
            prefs: {
              "sidebar.starterChats": { v: 1, enabled: true, used: [], dismissed: false },
            },
          },
        };
      case "ui.prefs.set":
        return { ok: true, payload: { prefs: params.prefs ?? {} } };
      case "sidebar.chats.list": {
        if (!includeOtherChatInSidebar || params.cursor || params.folder || params.pinnedOnly) {
          return { ok: true, payload: { sessions: [], nextCursor: null, folderStats: [], folderPages: [] } };
        }
        const at = new Date(Date.now() - 3_600_000).toISOString();
        return {
          ok: true,
          payload: {
            sessions: [
              {
                sessionKey: LONG_CHAT_KEY,
                sessionId: `s-${LONG_CHAT_KEY}`,
                agentId: "main",
                projectId: PROJECT,
                title: "Quarterly rollout notes",
                kind: "direct",
                isPinned: false,
                pinLabel: null,
                unread: false,
                updatedAt: at,
                lastTextAt: at,
                lastText: null,
              },
            ],
            nextCursor: null,
            folderStats: [],
            folderPages: [],
          },
        };
      }
      case "session_index.list":
        return { ok: true, payload: { sessions: [], total: 0 } };
      case "session_index.set_project":
        return { ok: true, payload: { ok: true } };
      case "sessions.messages.open": {
        const key = String(params.key ?? "");
        const page = pageFor(key, params);
        if (!page) {
          return {
            ok: true,
            payload: {
              subscribed: true,
              key,
              sessionPending: true,
              composerQueue: { sessionKey: key, paused: false, pauseReason: null, revision: 0, items: [] },
            },
          };
        }
        return {
          ok: true,
          payload: {
            subscribed: true,
            history: page,
            watermark: { ...page, messages: [] },
            activity: { status: null, activeRunId: null, queuedRunPending: false, autoContinuationPending: null },
            composerQueue: { sessionKey: key, paused: false, pauseReason: null, revision: 0, items: [] },
          },
        };
      }
      case "chat.history.page": {
        const key = String(params.sessionKey ?? "");
        const page = pageFor(key, params);
        if (!page) return { ok: false, error: { code: "NOT_FOUND", message: "session_not_found" } };
        const delayMs =
          key === SHORT_TAIL_LONG_CHAT_KEY && typeof params.before === "number"
            ? 260
            : replyMode === "slow" && key !== LONG_CHAT_KEY
              ? 1_200
              : 0;
        return { ok: true, payload: page, delayMs };
      }
      case "chat.activity":
        return { ok: true, payload: { status: null, activeRunId: null, queuedRunPending: false, autoContinuationPending: null } };
      case "chat.queue.list":
        return { ok: true, payload: { sessionKey: String(params.sessionKey ?? ""), paused: false, pauseReason: null, revision: 0, items: [] } };
      case "sessions.messages.subscribe":
        return { ok: true, payload: { subscribed: true } };
      case "agent":
      case "chat.send":
        return { ok: true, payload: startSend(params) };
      case "operator.inboxList":
      case "operator.inboxListAll":
        return { ok: true, payload: { requests: [], hasMore: false, nextCursor: null, counts: { total: 0, unread: 0 } } };
      case "operator.listRequests":
        return { ok: true, payload: { requests: [] } };
      case "trash.count":
        return { ok: true, payload: { count: 0 } };
      case "providers.health":
        return { ok: true, payload: { updatedAt: Date.now(), issues: [] } };
      case "permission.request.list":
        return { ok: true, payload: { requests: [] } };
      case "flow.runs.list":
        return { ok: true, payload: { runs: [], total: 0 } };
      case "shares.requests.list":
        return { ok: true, payload: { ok: true, requests: [] } };
      case "config.get":
        return { ok: true, payload: { config: {} } };
      case "routing.get":
        return { ok: true, payload: { table: {} } };
      case "sessions.active":
        return { ok: true, payload: { ts: Date.now(), runs: [] } };
      case "usage.status":
        return { ok: true, payload: { updatedAt: Date.now(), providers: [] } };
      default:
        return { ok: true, payload: {} };
    }
  };

  return {
    async install() {
      await page.routeWebSocket(WS, (ws) => {
        socket = ws;
        ws.send(JSON.stringify({ type: "event", event: "connect.challenge", payload: { nonce: `nonce-${Date.now()}` } }));
        ws.onMessage((raw) => {
          const frame = JSON.parse(String(raw)) as { type: string; id: string; method: string; params?: Record<string, unknown> };
          if (frame.type !== "req") return;
          if (frame.method === "connect") {
            ws.send(
              JSON.stringify({
                type: "res",
                id: frame.id,
                ok: true,
                payload: {
                  type: "hello-ok",
                  protocol: 3,
                  server: { version: "4.2.5", host: "test", connId: "c-1", commit: "0000000000" },
                  features: { methods: METHODS, events: [] },
                  snapshot: { presence: [], health: {}, stateVersion: { presence: 0, health: 0 }, uptimeMs: 1000 },
                  policy: { maxPayload: 26214400, tickIntervalMs: 30000 },
                  auth: {
                    role: "operator",
                    scopes: ["operator.admin", "operator.read", "operator.write", "operator.approvals", "operator.pairing"],
                  },
                },
              }),
            );
            return;
          }
          const res = answer(frame.method, frame.params ?? {});
          const reply = () =>
            ws.send(
              JSON.stringify(
                res.ok
                  ? { type: "res", id: frame.id, ok: true, payload: res.payload }
                  : { type: "res", id: frame.id, ok: false, error: res.error },
              ),
            );
          if (res.delayMs && res.delayMs > 0) timers.push(setTimeout(reply, res.delayMs));
          else reply();
        });
      });
      await page.addInitScript(
        ({ url, scheme }) => {
          window.localStorage.setItem(
            "oc:gateway",
            JSON.stringify({ url, token: "test-token", sessionKey: "agent:main:main", language: "English", sidecarUrl: "", sidecarToken: "" }),
          );
          window.localStorage.setItem("player-one:home-announcement:v1-beta-community:dismissed", "1");
          window.localStorage.setItem("aa-theme", scheme);
        },
        { url: WS, scheme: theme },
      );
    },
    releaseUserEcho() {
      echoReleased = true;
      const fn = pendingUserEcho;
      if (fn) {
        pendingUserEcho = null;
        fn();
      }
    },
    startLongReply() {
      longReplyStarted = true;
      const fn = pendingLongReply;
      if (fn) {
        pendingLongReply = null;
        fn();
      }
    },
    dispose() {
      for (const t of timers) clearTimeout(t);
      timers.length = 0;
      pendingUserEcho = null;
      pendingLongReply = null;
    },
  };
}

/** Records the first message's viewport-relative top and optimistic->saved swap state on every animation frame. */
async function installFrameProbe(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __chatTopProbe: {
        samples: FrameSample[];
        hiddenFrames: HiddenFrame[];
        watchPrompt: string | null;
        started: boolean;
        reset: () => void;
        watch: (prompt: string) => void;
      };
    };
    w.__chatTopProbe = {
      samples: [],
      hiddenFrames: [],
      watchPrompt: null,
      started: false,
      reset() {
        this.samples = [];
        this.hiddenFrames = [];
        this.started = false;
      },
      watch(prompt: string) {
        this.watchPrompt = prompt;
        this.samples = [];
        this.hiddenFrames = [];
        this.started = false;
      },
    };
    const tick = () => {
      const probe = w.__chatTopProbe;
      const viewport = document.querySelector<HTMLElement>("[data-chat-transcript-region] [data-thread-spacer]")?.parentElement ?? null;
      const content = viewport?.querySelector<HTMLElement>("[data-thread-spacer]")?.previousElementSibling as HTMLElement | null;
      const visible = Boolean(
        viewport &&
        content &&
        getComputedStyle(viewport).visibility !== "hidden" &&
        getComputedStyle(content).visibility !== "hidden" &&
        Number(getComputedStyle(content).opacity) > 0.1,
      );
      if (viewport && visible) {
        const msgs = [...viewport.querySelectorAll<HTMLElement>("[data-message-id]")];
        const promptMsgs = probe.watchPrompt
          ? msgs.filter((el) => (el.textContent ?? "").includes(probe.watchPrompt!))
          : msgs;
        const first = promptMsgs[0] ?? msgs[0] ?? null;
        const firstRect = first ? first.getBoundingClientRect() : null;
        if (!probe.started && promptMsgs.length > 0 && firstRect && firstRect.height > 0) {
          probe.started = true;
        }
        if (probe.started) {
          const vpRect = viewport.getBoundingClientRect();
          const mtAuto = viewport.querySelector("[data-thread-top-room]")?.classList.contains("mt-auto") ?? false;
          probe.samples.push({
            t: Math.round(performance.now()),
            path: location.pathname,
            firstId: first?.getAttribute("data-message-id") ?? null,
            firstTop: first && firstRect && firstRect.height > 0 ? Math.round((firstRect.top - vpRect.top) * 10) / 10 : null,
            promptCount: promptMsgs.length,
            firstOptimistic: Boolean(first?.querySelector("span.footer-actions-trigger")),
            firstSaved: Boolean(first?.querySelector("button.footer-actions-trigger")),
            scrollTop: Math.round(viewport.scrollTop),
            scrollHeight: Math.round(viewport.scrollHeight),
            clientHeight: Math.round(viewport.clientHeight),
            msgCount: msgs.length,
            mtAuto,
          });
        }
      } else if (probe.started) {
        probe.hiddenFrames.push({
          t: Math.round(performance.now()),
          reason: !viewport ? "no-viewport" : "hidden",
        });
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

async function watchPrompt(page: Page, prompt: string) {
  await page.evaluate((text) => (window as unknown as { __chatTopProbe: { watch: (p: string) => void } }).__chatTopProbe.watch(text), prompt);
}

async function readFrameSamples(page: Page): Promise<FrameSample[]> {
  return page.evaluate(() => (window as unknown as { __chatTopProbe: { samples: FrameSample[] } }).__chatTopProbe.samples);
}

async function readProbeData(page: Page): Promise<{ samples: FrameSample[]; hiddenFrames: HiddenFrame[] }> {
  return page.evaluate(() => {
    const p = (window as unknown as { __chatTopProbe: { samples: FrameSample[]; hiddenFrames: HiddenFrame[] } }).__chatTopProbe;
    return { samples: p.samples, hiddenFrames: p.hiddenFrames };
  });
}

async function expectThemeApplied(page: Page, theme: Theme) {
  await expect(page.locator("html")).toHaveClass(theme === "dark" ? /\bdark\b/ : /^((?!\bdark\b).)*$/);
}

async function openStarterChat(page: Page, isPhone: boolean) {
  if (isPhone) {
    const toggle = page.locator("[data-sidebar-toggle-holder] button").first();
    await expect(toggle).toBeVisible({ timeout: 30_000 });
    await toggle.click();
  }
  const starter = page.locator('[data-sidebar-starter-row="create-website"]').first();
  await expect(starter).toBeVisible({ timeout: 30_000 });
  await starter.click();
}

function summarizeTopDrift(samples: FrameSample[], hiddenFrames: HiddenFrame[] = []) {
  const tops = samples.map((s) => s.firstTop).filter((v): v is number => v !== null);
  const minTop = Math.min(...tops);
  const maxTop = Math.max(...tops);
  const swapAt = samples.find((s) => s.firstSaved)?.t ?? null;
  const hiddenOffsetsMs = hiddenFrames.map((f) => ({
    dtMs: swapAt !== null ? f.t - swapAt : null,
    reason: f.reason,
  }));
  return {
    count: samples.length,
    firstTop: tops[0],
    lastTop: tops[tops.length - 1],
    minTop,
    maxTop,
    drift: Math.round((maxTop - minTop) * 10) / 10,
    everMtAuto: samples.some((s) => s.mtAuto),
    promptCounts: [...new Set(samples.map((s) => s.promptCount))],
    optimisticFrames: samples.filter((s) => s.firstOptimistic && !s.firstSaved).length,
    savedFrames: samples.filter((s) => s.firstSaved && !s.firstOptimistic).length,
    hiddenFrames: hiddenFrames.length,
    ...(hiddenOffsetsMs.length > 0 ? { hiddenOffsetsMs } : {}),
  };
}

/** Asserts the page's optimistic copy appeared first, swapped cleanly to the saved row via clientMessageId, and never duplicated or vanished. */
function expectCleanOptimisticToSavedSwap(samples: FrameSample[], hiddenFrames: HiddenFrame[], label: string) {
  const stats = summarizeTopDrift(samples, hiddenFrames);
  const diag = JSON.stringify(stats);
  console.log(`[new-chat-stats] ${label}: ${diag}`);
  expect(samples.length, `samples=${diag}`).toBeGreaterThan(4);
  expect(samples.every((s) => s.promptCount === 1 && s.firstTop !== null), `promptCount must stay 1 across every frame: ${diag}`).toBe(true);
  const firstSavedIdx = samples.findIndex((s) => s.firstSaved);
  expect(firstSavedIdx, `optimistic->saved swap must happen after >=1 optimistic frame: ${diag}`).toBeGreaterThan(0);
  expect(
    samples.slice(0, firstSavedIdx).every((s) => s.firstOptimistic && !s.firstSaved),
    `frames before swap must show optimistic copy: ${diag}`,
  ).toBe(true);
  expect(
    samples.slice(firstSavedIdx).every((s) => s.firstSaved && !s.firstOptimistic),
    `frames from swap onward must show saved row: ${diag}`,
  ).toBe(true);
  expect(samples[0].firstId, `optimistic row must use clientMessageId correlation: ${diag}`).toMatch(/^msg-client-/);
  expect(samples[firstSavedIdx].firstId, `saved row must keep the same clientMessageId node: ${diag}`).toBe(samples[0].firstId);
  return stats;
}

for (const form of [
  { name: "desktop", isPhone: false, viewport: { width: 1280, height: 800 } },
  { name: "phone", isPhone: true, viewport: { width: 390, height: 844 } },
] as const) {
  test.describe(`new chat starts at the top (${form.name} ${form.viewport.width}x${form.viewport.height})`, () => {
    test.use({ viewport: form.viewport, hasTouch: form.isPhone, isMobile: form.isPhone });
    test.setTimeout(90_000);

    for (const theme of ["light", "dark"] as const) {
      test(`1. Things to try starts at the top and stays within 2 px across frames (${theme})`, async ({ page }, testInfo) => {
        const prompt = "Create a website for me";
        const gateway = createFakeChatGateway(page, { theme, replyMode: "short", holdUserEcho: true });
        await gateway.install();
        await installFrameProbe(page);
        try {
          await page.goto("/");
          await expectThemeApplied(page, theme);
          await watchPrompt(page, prompt);
          await openStarterChat(page, form.isPhone);
          await expect(page.locator("[data-chat-transcript-region]").getByText(prompt)).toBeVisible({ timeout: 30_000 });
          await expect
            .poll(async () => (await readFrameSamples(page)).filter((s) => s.promptCount === 1 && s.firstOptimistic && !s.firstSaved).length, { timeout: 15_000 })
            .toBeGreaterThanOrEqual(3);

          gateway.releaseUserEcho();
          await expect(page.getByText(SHORT_REPLY)).toBeVisible({ timeout: 15_000 });
          // Give any late settle or load-older round trip time to fire.
          await page.waitForTimeout(500);

          const { samples, hiddenFrames } = await readProbeData(page);
          await saveShot(page, testInfo, `1-things-to-try-${form.name}-${theme}`);
          const stats = expectCleanOptimisticToSavedSwap(samples, hiddenFrames, `1-things-to-try-${form.name}-${theme}`);
          await expect(page.locator("[data-chat-transcript-region]").getByText(prompt)).toHaveCount(1);
          expect(stats.firstTop, `firstTop stats=${JSON.stringify(stats)}`).toBeLessThanOrEqual(100);
          expect(stats.drift, `drift stats=${JSON.stringify(stats)}`).toBeLessThanOrEqual(2);
        } finally {
          gateway.dispose();
        }
      });
    }

    test("2. ordinary new chat with typed first message stays at the top within 2 px (light)", async ({ page }, testInfo) => {
      const prompt = "Draft a short launch checklist for Friday.";
      const gateway = createFakeChatGateway(page, { theme: "light", replyMode: "short", holdUserEcho: true });
      await gateway.install();
      await installFrameProbe(page);
      try {
        await page.goto("/");
        await watchPrompt(page, prompt);
        const box = page.locator(".composer-root textarea").first();
        await expect(box).toBeVisible({ timeout: 30_000 });
        await box.click();
        await page.keyboard.type(prompt);
        await page.keyboard.press("Enter");
        await expect(page.locator("[data-chat-transcript-region]").getByText(prompt)).toBeVisible({ timeout: 15_000 });
        await expect
          .poll(async () => (await readFrameSamples(page)).filter((s) => s.promptCount === 1 && s.firstOptimistic && !s.firstSaved).length, { timeout: 15_000 })
          .toBeGreaterThanOrEqual(3);

        gateway.releaseUserEcho();
        await expect(page.getByText(SHORT_REPLY)).toBeVisible({ timeout: 15_000 });
        await page.waitForTimeout(500);

        const { samples, hiddenFrames } = await readProbeData(page);
        await saveShot(page, testInfo, `2-typed-new-chat-${form.name}-light`);
        const stats = expectCleanOptimisticToSavedSwap(samples, hiddenFrames, `2-typed-new-chat-${form.name}-light`);
        await expect(page.locator("[data-chat-transcript-region]").getByText(prompt)).toHaveCount(1);
        expect(stats.firstTop, `firstTop stats=${JSON.stringify(stats)}`).toBeLessThanOrEqual(100);
        expect(stats.drift, `drift stats=${JSON.stringify(stats)}`).toBeLessThanOrEqual(2);
      } finally {
        gateway.dispose();
      }
    });

    for (const theme of ["light", "dark"] as const) {
      test(`3. long answer stays at top until full, then follows the end (${theme})`, async ({ page }, testInfo) => {
        const prompt = "Write a detailed rollout plan.";
        const gateway = createFakeChatGateway(page, { theme, replyMode: "long", holdUserEcho: true });
        await gateway.install();
        await installFrameProbe(page);
        try {
          await page.goto("/");
          await expectThemeApplied(page, theme);
          await watchPrompt(page, prompt);
          const box = page.locator(".composer-root textarea").first();
          await expect(box).toBeVisible({ timeout: 30_000 });
          await box.click();
          await page.keyboard.type(prompt);
          await page.keyboard.press("Enter");
          await expect(page.locator("[data-chat-transcript-region]").getByText(prompt)).toBeVisible({ timeout: 15_000 });
          await expect
            .poll(async () => (await readFrameSamples(page)).filter((s) => s.scrollHeight <= s.clientHeight + 1 && s.firstOptimistic).length, { timeout: 15_000 })
            .toBeGreaterThanOrEqual(3);

          gateway.releaseUserEcho();
          await expect
            .poll(async () => (await readFrameSamples(page)).filter((s) => s.scrollHeight <= s.clientHeight + 1 && s.firstSaved).length, { timeout: 15_000 })
            .toBeGreaterThanOrEqual(2);

          gateway.startLongReply();
          await expect(page.getByText(LONG_PARAGRAPHS[LONG_PARAGRAPHS.length - 1])).toBeVisible({ timeout: 20_000 });
          await page.waitForTimeout(400);

          const { samples, hiddenFrames } = await readProbeData(page);
          const preOverflow = samples.filter((s) => s.scrollHeight <= s.clientHeight + 1);
          expect(preOverflow.length).toBeGreaterThan(1);
          const preStats = summarizeTopDrift(preOverflow, hiddenFrames);
          console.log(`[new-chat-stats] 3-long-answer-${form.name}-${theme}: ${JSON.stringify(preStats)}`);
          expect(preStats.firstTop, `preOverflow=${JSON.stringify(preStats)}`).toBeLessThanOrEqual(100);
          expect(preStats.drift, `preOverflow=${JSON.stringify(preStats)}`).toBeLessThanOrEqual(2);
          expect(preOverflow.every((s) => s.scrollTop === 0)).toBe(true);
          await expect(page.locator("[data-chat-transcript-region]").getByText(prompt)).toHaveCount(1);

          const end = await page.evaluate(() => {
            const vp = document.querySelector<HTMLElement>("[data-chat-transcript-region] [data-thread-spacer]")?.parentElement;
            if (!vp) return null;
            return {
              scrollTop: vp.scrollTop,
              scrollHeight: vp.scrollHeight,
              clientHeight: vp.clientHeight,
              gap: vp.scrollHeight - vp.scrollTop - vp.clientHeight,
            };
          });
          expect(end).not.toBeNull();
          expect(end!.scrollTop).toBeGreaterThan(200);
          expect(end!.gap).toBeLessThanOrEqual(2);
          await saveShot(page, testInfo, `3-long-answer-${form.name}-${theme}`);
        } finally {
          gateway.dispose();
        }
      });
    }

    test("4. reload of that short chat keeps its messages at the top (light)", async ({ page }, testInfo) => {
      const prompt = "Create a website for me";
      const gateway = createFakeChatGateway(page, { theme: "light", replyMode: "short" });
      await gateway.install();
      try {
        await page.goto("/");
        await openStarterChat(page, form.isPhone);
        await expect(page.getByText(SHORT_REPLY)).toBeVisible({ timeout: 15_000 });
        await expect(page.locator("[data-chat-transcript-region]").getByText(prompt)).toHaveCount(1);
        await page.waitForTimeout(300);

        await page.reload();
        await expect(page.getByText(SHORT_REPLY)).toBeVisible({ timeout: 30_000 });
        await page.waitForTimeout(400);
        await expect(page.locator("[data-chat-transcript-region]").getByText(prompt)).toHaveCount(1);

        const metrics = await page.evaluate(() => {
          const vp = document.querySelector<HTMLElement>("[data-chat-transcript-region] [data-thread-spacer]")?.parentElement;
          const first = vp?.querySelector<HTMLElement>("[data-message-id]");
          if (!vp || !first) return null;
          return {
            scrollTop: vp.scrollTop,
            firstTop: Math.round((first.getBoundingClientRect().top - vp.getBoundingClientRect().top) * 10) / 10,
          };
        });
        expect(metrics).not.toBeNull();
        expect(metrics!.scrollTop).toBe(0);
        expect(metrics!.firstTop).toBeLessThanOrEqual(100);
        await saveShot(page, testInfo, `4-reload-short-chat-${form.name}-light`);
      } finally {
        gateway.dispose();
      }
    });

    test("5. long chat with older history opens at its end, and short opening page with older rows opens without gap or jump (light)", async ({ page }, testInfo) => {
      const gateway = createFakeChatGateway(page, { theme: "light", replyMode: "short" });
      await gateway.install();
      try {
        // 5a: long chat with older history opens at its end.
        await page.goto(`/chat/${LONG_CHAT_KEY.replaceAll(":", "/")}`);
        await expect(page.getByText("Final message in the long chat history.")).toBeVisible({ timeout: 30_000 });
        await page.waitForTimeout(300);
        const longMetrics = await page.evaluate(() => {
          const vp = document.querySelector<HTMLElement>("[data-chat-transcript-region] [data-thread-spacer]")?.parentElement;
          if (!vp) return null;
          return {
            scrollTop: vp.scrollTop,
            gap: vp.scrollHeight - vp.scrollTop - vp.clientHeight,
          };
        });
        expect(longMetrics).not.toBeNull();
        expect(longMetrics!.scrollTop).toBeGreaterThan(200);
        expect(longMetrics!.gap).toBeLessThanOrEqual(2);

        // 5b: short opening page with older drawable rows (opens at end with no gap, stays put when older page lands).
        await page.goto(`/chat/${SHORT_TAIL_LONG_CHAT_KEY.replaceAll(":", "/")}`);
        await expect(page.getByText(SHORT_TAIL_LATEST)).toBeVisible({ timeout: 30_000 });
        const beforeBottom = await page.evaluate(() => {
          const vp = document.querySelector<HTMLElement>("[data-chat-transcript-region] [data-thread-spacer]")?.parentElement;
          const msgs = vp ? [...vp.querySelectorAll<HTMLElement>("[data-message-id]")] : [];
          const last = msgs[msgs.length - 1];
          if (!vp || !last) return null;
          return Math.round((vp.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom) * 10) / 10;
        });
        expect(beforeBottom).not.toBeNull();
        expect(beforeBottom!).toBeLessThanOrEqual(96);

        // Wait for the older page (260 ms server delay) to arrive and prepend above.
        await expect(page.getByText("Earlier reply 35: all builds are green and waiting on final sign-off.")).toBeAttached({ timeout: 15_000 });
        await page.waitForTimeout(300);
        const after = await page.evaluate(() => {
          const vp = document.querySelector<HTMLElement>("[data-chat-transcript-region] [data-thread-spacer]")?.parentElement;
          const msgs = vp ? [...vp.querySelectorAll<HTMLElement>("[data-message-id]")] : [];
          const last = msgs[msgs.length - 1];
          if (!vp || !last) return null;
          return {
            bottomGap: Math.round((vp.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom) * 10) / 10,
            scrollGap: Math.round(vp.scrollHeight - vp.scrollTop - vp.clientHeight),
            scrollTop: Math.round(vp.scrollTop),
          };
        });
        expect(after).not.toBeNull();
        expect(after!.scrollTop).toBeGreaterThan(200);
        expect(after!.scrollGap).toBeLessThanOrEqual(2);
        expect(Math.abs(after!.bottomGap - beforeBottom!)).toBeLessThanOrEqual(2);
        await saveShot(page, testInfo, `5-long-chat-older-history-${form.name}-light`);
      } finally {
        gateway.dispose();
      }
    });

    test("6. leaving a Things to try chat mid-first-reply and coming back keeps the first message at the top within 2 px (light)", async ({ page }, testInfo) => {
      const gateway = createFakeChatGateway(page, { theme: "light", replyMode: "slow", includeOtherChatInSidebar: true });
      await gateway.install();
      await installFrameProbe(page);
      try {
        await page.goto("/");
        await openStarterChat(page, form.isPhone);
        await expect(page.getByText("Create a website for me").first()).toBeVisible({ timeout: 30_000 });
        const starterPath = new URL(page.url()).pathname;
        // Give the seq-4 session.message push (90 ms) time to land while the reply (1.4 s+) and recovery (1.2 s) are still running.
        await page.waitForTimeout(300);

        // Leave to another chat inside the app (preserves the in-memory revisit seed cache).
        if (form.isPhone) {
          const toggle = page.locator("[data-sidebar-toggle-holder] button").first();
          await expect(toggle).toBeVisible({ timeout: 15_000 });
          await toggle.click();
        }
        const otherRow = page.locator("[data-sidebar-chat-row]", { hasText: "Quarterly rollout notes" }).first();
        await expect(otherRow).toBeVisible({ timeout: 15_000 });
        await otherRow.click();
        await expect(page.getByText("Final message in the long chat history.")).toBeVisible({ timeout: 30_000 });

        // Reset the frame probe and return to the starter chat via in-app history.
        await page.evaluate(() => (window as unknown as { __chatTopProbe: { reset: () => void } }).__chatTopProbe.reset());
        await page.evaluate(() => window.history.back());
        await expect(page.getByText("Create a website for me").first()).toBeVisible({ timeout: 30_000 });
        await expect(page.getByText(SHORT_REPLY)).toBeVisible({ timeout: 15_000 });
        await page.waitForTimeout(400);

        const samples = (await readFrameSamples(page)).filter((s) => s.path === starterPath);
        expect(samples.length).toBeGreaterThan(2);
        const stats = summarizeTopDrift(samples);
        await saveShot(page, testInfo, `6-revisit-during-first-reply-${form.name}-light`);
        await expect(page.locator("[data-chat-transcript-region]").getByText("Create a website for me")).toHaveCount(1);
        expect(stats.firstTop, `firstTop stats=${JSON.stringify(stats)}`).toBeLessThanOrEqual(100);
        expect(stats.drift, `drift stats=${JSON.stringify(stats)}`).toBeLessThanOrEqual(2);
        expect(stats.everMtAuto, `everMtAuto stats=${JSON.stringify(stats)}`).toBe(false);
      } finally {
        gateway.dispose();
      }
    });
  });
}
