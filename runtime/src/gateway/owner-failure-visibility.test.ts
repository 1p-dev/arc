import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createDebugSessionReadTool } from "../agents/tools/debug-session-read.js";
import { insideSessionPassesOn } from "../agents/tools/policy/inside-session.js";
import { historyForSandboxedReader } from "../agents/tools/sessions-history-format.js";
import { createSessionsHistoryTool } from "../agents/tools/sessions-history-tool.js";
import { attachRecentMessages } from "../agents/tools/sessions-list-row.js";
import { createSessionDigestTool } from "../agents/tools/sessions/session-digest.js";
import { createArcLiveHandlers } from "../arc-live/rpc.js";
import { liveDeps, teamRow } from "../arc-live/rpc.test-helpers.js";
import { CONTACT_FAILURE_TEXT } from "../canon/contact-failure.js";
import { sessionKeysMatchingFirstText } from "../chat-catalog/first-text-search.js";
import { sessionIndexSearch } from "../chat-catalog/session-index.js";
import { setRuntimeConfigSnapshot, clearRuntimeConfigSnapshot } from "../config/io.js";
import { buildCronChatPost } from "../cron/chat-delivery.js";
import { appendCronRunLog, resolveCronRunLogPath } from "../cron/run-log.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { setPlayerOneDbPathForTests, closePlayerOneDb, getPlayerOneDb } from "../player-one-db/database.js";
import { clearGatewaySessionInputRuntime, setGatewaySessionInputRuntime } from "../plugins/runtime/index.js";
import {
  filterTranscriptMessagesForNonOwner,
  isNoAnswerFailureMessage,
  redactScheduledTaskFailureTextForNonOwner,
  sanitizeCronFailureAlertError,
} from "../sessions/owner-failure-redaction.js";
import { buildReadonlyItems } from "../sharing/readonly/snapshot-build.js";
import {
  filterMessagesForClient,
  isCardOnlyBroadcastEvent,
  isOwnerVisibilityClient,
  isOwnerVisibilityHttpAuth,
  markOwnerFailureChatErrorPayload,
  redactAgentWaitErrorForClient,
  redactBroadcastEventForNonOwner,
  redactDedupeEntryForClient,
} from "./owner-failure-visibility.js";
import { createGatewayBroadcaster } from "./server-broadcast.js";
import { readAgentRunTerminalOutcome } from "./server-methods/agent-job.js";
import { readTerminalSnapshotFromDedupeEntry } from "./server-methods/agent-wait-dedupe.js";
import { agentHandlers } from "./server-methods/agent.js";
import { chatAppendHandlers } from "./server-methods/chat-append.js";
import { cronHandlers } from "./server-methods/cron.js";
import { debugHandlers } from "./server-methods/debug.js";
import { observeHandlers } from "./server-methods/observe.js";
import { sessionIndexHandlers } from "./server-methods/session-index.js";
import type { GatewayWsClient } from "./server/ws-types.js";
import { readSessionPreviewItemsFromTranscript } from "./session-utils.fs.js";
import { recentChatFromTranscript } from "./voice-recent-chat.js";

function makeClient(
  role: string,
  scopes: string[],
  opts?: { connId?: string; internal?: GatewayWsClient["internal"] },
) {
  const socket = { bufferedAmount: 0, send: vi.fn(), close: vi.fn() };
  const client: GatewayWsClient = {
    socket: socket as unknown as GatewayWsClient["socket"],
    connect: {
      role,
      scopes,
      client: { id: "webchat-ui", mode: "webchat" },
    } as unknown as GatewayWsClient["connect"],
    connId: opts?.connId ?? "conn-1",
    ...(opts?.internal ? { internal: opts.internal } : {}),
  };
  return { client, socket };
}

function makeNoAnswerMessage(opts?: { cardOnly?: boolean }) {
  return {
    role: "user",
    content: "[system] ⚠️ GPT-6.3 Astra can't answer right now. Work: hit its usage limit.",
    provenance: { kind: "internal_system" },
    playerOneSystem: {
      type: "rate-limit",
      severity: "warn",
      forwardToModel: true,
      data: {
        ...(opts?.cardOnly ? { cardOnly: true } : {}),
        rawError: "openai/gpt-6.3-astra: Work (openai-codex:work) rate limited",
        provider: "openai-codex",
        modelFailure: {
          reason: "rate_limit",
          provider: "openai-codex",
          title: "GPT-6.3 Astra can't answer right now",
          message: "Work: hit its usage limit.",
          action: { label: "Check accounts", path: "/admin/accounts" },
          attempts: [{ provider: "openai-codex", model: "gpt-6.3-astra", error: "Work hit limit" }],
          availableProviders: [],
          trace: [],
          why: "Work hit limit",
          errors: [],
          remedy: "Switch to Spare",
          noAnswer: {
            model: { ref: "openai-codex/gpt-6.3-astra", name: "GPT-6.3 Astra" },
            accounts: [
              {
                name: "Work",
                profileId: "openai-codex:work",
                reason: "usage_limit",
                pool: "Work Pool",
              },
            ],
            use: {
              ref: "openai-codex/gpt-6.2-astra",
              name: "GPT-6.2 Astra",
              account: "Spare",
              profileId: "openai-codex:spare",
              provider: "OpenAI",
              bill: "may_bill",
              billing: "plan",
            },
            pressed: {
              choice: "use",
              name: "GPT-6.2 Astra",
              account: "Spare",
              at: 1_700_000_000_000,
            },
            mayHaveActed: false,
            ownMessage: true,
          },
        },
      },
    },
  };
}

describe("owner failure visibility", () => {
  it("recognizes owner vs non-owner gateway clients", () => {
    const owner = makeClient("operator", ["operator.admin", "operator.write"]).client;
    const readOnlyDevice = makeClient("operator", ["operator.read", "operator.write"]).client;
    const software = makeClient("operator", ["operator.admin"], {
      internal: { platformCaller: { actor: "sw-1" } as never },
    }).client;
    const nonOwnerApiKey = {
      connect: { role: "operator", scopes: ["operator.write"] },
      internal: { apiKeyCaller: { keyId: "k1", scopes: ["mcp.read"] } },
    };
    const ownerApiKey = {
      connect: { role: "operator", scopes: ["operator.write"] },
      internal: { apiKeyCaller: { keyId: "k2", scopes: ["mcp.read", "mcp.owner"] } },
    };

    expect(isOwnerVisibilityClient(owner)).toBe(true);
    expect(isOwnerVisibilityClient(readOnlyDevice)).toBe(false);
    expect(isOwnerVisibilityClient(software)).toBe(false);
    expect(isOwnerVisibilityClient(nonOwnerApiKey as never)).toBe(false);
    expect(isOwnerVisibilityClient(ownerApiKey as never)).toBe(true);
    expect(isOwnerVisibilityClient(null)).toBe(false);
  });

  it("recognizes owner vs non-owner HTTP session history auth", () => {
    expect(isOwnerVisibilityHttpAuth({ method: "token" })).toBe(true);
    expect(isOwnerVisibilityHttpAuth({ method: "platform-caller" })).toBe(false);
    expect(isOwnerVisibilityHttpAuth({ localRuntimeCapability: { capabilityId: "cap-1" } })).toBe(false);
    expect(isOwnerVisibilityHttpAuth({ phoneLineKey: { id: "line-1" } })).toBe(false);
    expect(isOwnerVisibilityHttpAuth({ method: "api-key", apiKey: { scopes: ["history.read"] } })).toBe(false);
    expect(
      isOwnerVisibilityHttpAuth({
        method: "api-key",
        apiKey: { scopes: ["history.read", "mcp.owner"] },
      }),
    ).toBe(true);
  });

  it("omits cardOnly entries and neutralizes noAnswer failure rows for non-owner readers", () => {
    const ordinary = { role: "user", content: "Hello" };
    const cardOnly = makeNoAnswerMessage({ cardOnly: true });
    const regularFailure = makeNoAnswerMessage();
    expect(isNoAnswerFailureMessage(regularFailure)).toBe(true);

    const owner = makeClient("operator", ["operator.admin"]).client;
    const nonOwner = makeClient("operator", ["operator.read", "operator.write"]).client;

    expect(filterMessagesForClient([ordinary, cardOnly, regularFailure], owner)).toHaveLength(3);

    const filtered = filterMessagesForClient([ordinary, cardOnly, regularFailure], nonOwner);
    expect(filtered).toHaveLength(2);
    expect(filtered[0]).toBe(ordinary);
    const serialized = JSON.stringify(filtered[1]);
    expect(serialized).toContain(CONTACT_FAILURE_TEXT);
    expect(serialized).not.toContain("Work");
    expect(serialized).not.toContain("Spare");
    expect(serialized).not.toContain("openai-codex:work");
    expect(serialized).not.toContain("Work Pool");
    expect(serialized).not.toContain("usage_limit");
    expect(serialized).not.toContain('"noAnswer"');
    expect(serialized).not.toContain('"pressed"');
  });

  it("gates cardOnly and noAnswer broadcasts per recipient in createGatewayBroadcaster", () => {
    const owner = makeClient("operator", ["operator.admin"], { connId: "owner-1" });
    const nonAdmin = makeClient("operator", ["operator.read", "operator.write"], {
      connId: "reader-1",
    });
    const broadcaster = createGatewayBroadcaster({
      clients: new Set([owner.client, nonAdmin.client]),
    });

    const cardOnlyMsg = makeNoAnswerMessage({ cardOnly: true });
    expect(
      isCardOnlyBroadcastEvent("session.message", {
        sessionKey: "agent:main:main",
        message: cardOnlyMsg,
      }),
    ).toBe(true);
    broadcaster.broadcastToConnIds(
      "session.message",
      { sessionKey: "agent:main:main", message: cardOnlyMsg },
      new Set(["owner-1", "reader-1"]),
    );
    expect(owner.socket.send).toHaveBeenCalledTimes(1);
    expect(nonAdmin.socket.send).not.toHaveBeenCalled();

    const regularMsg = makeNoAnswerMessage();
    broadcaster.broadcastToConnIds(
      "session.message",
      { sessionKey: "agent:main:main", message: regularMsg },
      new Set(["owner-1", "reader-1"]),
    );
    expect(owner.socket.send).toHaveBeenCalledTimes(2);
    expect(nonAdmin.socket.send).toHaveBeenCalledTimes(1);
    const nonAdminFrame = String(nonAdmin.socket.send.mock.calls[0]?.[0] ?? "");
    expect(nonAdminFrame).toContain(CONTACT_FAILURE_TEXT);
    expect(nonAdminFrame).not.toContain("Work");
    expect(nonAdminFrame).not.toContain("Spare");
    expect(nonAdminFrame).not.toContain("openai-codex:work");

    const agentPayload = {
      runId: "run-1",
      stream: "lifecycle",
      sessionKey: "agent:main:main",
      data: {
        phase: "error",
        error: "Work: hit its usage limit.",
        rawError: "openai-codex:work rate limited",
        modelFailure: makeNoAnswerMessage().playerOneSystem.data.modelFailure,
      },
    };
    broadcaster.broadcast("agent", agentPayload);
    const nonAdminAgentFrame = String(nonAdmin.socket.send.mock.calls[1]?.[0] ?? "");
    expect(nonAdminAgentFrame).toContain(CONTACT_FAILURE_TEXT);
    expect(nonAdminAgentFrame).not.toContain("Work");
    expect(nonAdminAgentFrame).not.toContain("openai-codex:work");

    const chatErrPayload = {
      runId: "run-1",
      sessionKey: "agent:main:main",
      seq: 1,
      state: "error",
      errorMessage: "Work: hit its usage limit.",
    };
    markOwnerFailureChatErrorPayload(chatErrPayload);
    const redactedChat = redactBroadcastEventForNonOwner("chat", chatErrPayload);
    expect(redactedChat.changed).toBe(true);
    expect(redactedChat.payload).toMatchObject({ errorMessage: CONTACT_FAILURE_TEXT });
  });

  it("neutralizes non-sandboxed noAnswer entries and applies stand-ins in historyForSandboxedReader", () => {
    const failure = makeNoAnswerMessage();
    const systemNotice = {
      role: "user",
      content: "[system] Account Work paused",
      playerOneSystem: {
        type: "account-failover",
        severity: "info",
        data: { reason: "Work paused" },
      },
    };
    const out = historyForSandboxedReader([failure, systemNotice], (text) => text.replace(/Work/g, "acct-1"));
    expect(out).toHaveLength(2);
    const first = JSON.stringify(out[0]);
    expect(first).toContain(CONTACT_FAILURE_TEXT);
    expect(first).not.toContain("Work");
    expect(first).not.toContain("Spare");
    expect(JSON.stringify(out[1])).toContain("acct-1");
    expect(JSON.stringify(out[1])).not.toContain("Work");
  });

  it("neutralizes model-walk raw errors for outbound cron failure alerts", () => {
    const raw =
      "ModelFallbackFailureError: All models failed (1): openai-codex/gpt-6.3-astra: Work (openai-codex:work) rate limited (rate_limit)";
    expect(sanitizeCronFailureAlertError(raw)).toBe(CONTACT_FAILURE_TEXT);
    expect(sanitizeCronFailureAlertError("wrong model id")).toBe("wrong model id");
    expect(filterTranscriptMessagesForNonOwner([{ role: "user", content: "hi" }])).toHaveLength(1);
  });

  it("redacts model-walk error strings on cron broadcasts and unmarked chat error events for non-owners", () => {
    const raw =
      "ModelFallbackFailureError: All models failed (1): openai-codex/gpt-6.3-astra: Work (openai-codex:work) rate limited (rate_limit)";
    const owner = makeClient("operator", ["operator.admin"], { connId: "owner-cron" });
    const nonAdmin = makeClient("operator", ["operator.read"], { connId: "reader-cron" });
    const broadcaster = createGatewayBroadcaster({
      clients: new Set([owner.client, nonAdmin.client]),
    });

    broadcaster.broadcast("cron", { jobId: "job-1", action: "finished", status: "error", error: raw });
    expect(String(owner.socket.send.mock.calls[0]?.[0] ?? "")).toContain("openai-codex:work");
    const nonAdminCron = String(nonAdmin.socket.send.mock.calls[0]?.[0] ?? "");
    expect(nonAdminCron).toContain(CONTACT_FAILURE_TEXT);
    expect(nonAdminCron).not.toContain("openai-codex:work");

    const unmarkedChatErr = redactBroadcastEventForNonOwner("chat", {
      runId: "run-2",
      sessionKey: "agent:main:main",
      seq: 1,
      state: "error",
      errorMessage: raw,
    });
    expect(unmarkedChatErr.changed).toBe(true);
    expect(unmarkedChatErr.payload).toMatchObject({ errorMessage: CONTACT_FAILURE_TEXT });

    const ordinaryCron = redactBroadcastEventForNonOwner("cron", {
      jobId: "job-1",
      action: "finished",
      status: "error",
      error: "network timeout",
    });
    expect(ordinaryCron.changed).toBe(false);
  });

  it("redacts model-walk errors in cron.list and cron.runs for non-owner callers while keeping them for owners", async () => {
    const raw =
      "ModelFallbackFailureError: All models failed (1): openai-codex/gpt-6.3-astra: Work (openai-codex:work) rate limited (rate_limit)";
    const owner = makeClient("operator", ["operator.admin"]).client;
    const nonOwner = makeClient("operator", ["operator.read"]).client;
    const dir = mkdtempSync(join(tmpdir(), "cron-vis-"));
    try {
      const storePath = join(dir, "jobs.json");
      const logPath = resolveCronRunLogPath({ storePath, jobId: "job-1" });
      await appendCronRunLog(logPath, {
        ts: Date.now(),
        jobId: "job-1",
        action: "finished",
        status: "error",
        error: raw,
      });
      const job = { id: "job-1", name: "Daily", state: { lastError: raw } };
      const context = {
        cron: {
          list: async () => [job],
          listPage: async () => ({ jobs: [job], total: 1, offset: 0, limit: 50, hasMore: false, nextOffset: null }),
        },
        cronStorePath: storePath,
      };

      const callCron = async (
        method: "cron.list" | "cron.runs",
        params: Record<string, unknown>,
        client: unknown,
      ): Promise<Record<string, unknown>> => {
        const respond = vi.fn();
        await cronHandlers[method]({
          params,
          respond: respond as never,
          context: context as never,
          client: client as never,
          req: { type: "req", id: "req-1", method },
          isWebchatConnect: () => false,
        });
        expect(respond.mock.calls[0]?.[0]).toBe(true);
        return respond.mock.calls[0]?.[1] as Record<string, unknown>;
      };

      const ownerList = await callCron("cron.list", {}, owner);
      expect(JSON.stringify(ownerList)).toContain("openai-codex:work");
      const nonOwnerList = await callCron("cron.list", {}, nonOwner);
      expect(JSON.stringify(nonOwnerList)).toContain(CONTACT_FAILURE_TEXT);
      expect(JSON.stringify(nonOwnerList)).not.toContain("openai-codex:work");

      const ownerRuns = await callCron("cron.runs", { scope: "job", id: "job-1" }, owner);
      expect(JSON.stringify(ownerRuns)).toContain("openai-codex:work");
      const nonOwnerRuns = await callCron("cron.runs", { scope: "job", id: "job-1" }, nonOwner);
      expect(JSON.stringify(nonOwnerRuns)).toContain(CONTACT_FAILURE_TEXT);
      expect(JSON.stringify(nonOwnerRuns)).not.toContain("openai-codex:work");

      const nonOwnerAllRuns = await callCron("cron.runs", { scope: "all" }, nonOwner);
      expect(JSON.stringify(nonOwnerAllRuns)).toContain(CONTACT_FAILURE_TEXT);
      expect(JSON.stringify(nonOwnerAllRuns)).not.toContain("openai-codex:work");

      // Non-owner `query` must match against redacted error text, not raw account/profile substrings.
      const ownerQueryJob = await callCron(
        "cron.runs",
        { scope: "job", id: "job-1", query: "openai-codex:work" },
        owner,
      );
      expect(ownerQueryJob.total).toBe(1);
      const nonOwnerQueryJob = await callCron(
        "cron.runs",
        { scope: "job", id: "job-1", query: "openai-codex:work" },
        nonOwner,
      );
      expect(nonOwnerQueryJob.total).toBe(0);
      expect(nonOwnerQueryJob.entries).toEqual([]);

      const ownerQueryAll = await callCron("cron.runs", { scope: "all", query: "openai-codex:work" }, owner);
      expect(ownerQueryAll.total).toBe(1);
      const nonOwnerQueryAll = await callCron("cron.runs", { scope: "all", query: "openai-codex:work" }, nonOwner);
      expect(nonOwnerQueryAll.total).toBe(0);
      expect(nonOwnerQueryAll.entries).toEqual([]);

      const nonOwnerQueryNeutral = await callCron(
        "cron.runs",
        { scope: "job", id: "job-1", query: CONTACT_FAILURE_TEXT },
        nonOwner,
      );
      expect(nonOwnerQueryNeutral.total).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts dedupe replies and agent.wait errors for non-owners while keeping them for owners", async () => {
    const raw =
      "ModelFallbackFailureError: All models failed (1): openai-codex/gpt-6.3-astra: Work (openai-codex:work) rate limited (rate_limit)";
    const formatted = "GPT-6.3 Astra can't answer right now. Work (openai-codex:work) hit its usage limit.";
    const owner = makeClient("operator", ["operator.admin"]).client;
    const nonOwner = makeClient("operator", ["operator.write"]).client;

    const dedupeEntry = {
      ts: Date.now(),
      ok: false,
      payload: { runId: "run-dedupe-1", status: "error", summary: formatted },
      error: { code: "UNAVAILABLE", message: formatted },
      ownerFailure: true,
    };
    expect(redactDedupeEntryForClient(dedupeEntry, owner)).toBe(dedupeEntry);
    const redactedDedupe = redactDedupeEntryForClient(dedupeEntry, nonOwner);
    expect(redactedDedupe.payload).toMatchObject({ summary: CONTACT_FAILURE_TEXT });
    expect(redactedDedupe.error?.message).toBe(CONTACT_FAILURE_TEXT);
    expect(readTerminalSnapshotFromDedupeEntry(dedupeEntry)?.ownerFailure).toBe(true);

    const ordinaryDedupe = {
      ts: Date.now(),
      ok: false,
      payload: { runId: "run-dedupe-2", status: "error", summary: "network timeout" },
      error: { code: "UNAVAILABLE", message: "network timeout" },
    };
    expect(redactDedupeEntryForClient(ordinaryDedupe, nonOwner)).toBe(ordinaryDedupe);

    const lifecycleRunId = `vis-lifecycle-${Date.now()}`;
    emitAgentEvent({
      runId: lifecycleRunId,
      stream: "lifecycle",
      data: {
        phase: "error",
        error: formatted,
        modelFailure: { reason: "rate_limit" },
      },
    });
    const outcome = readAgentRunTerminalOutcome(lifecycleRunId);
    expect(outcome?.ownerFailure).toBe(true);
    expect(redactAgentWaitErrorForClient(outcome!, owner)).toBe(formatted);
    expect(redactAgentWaitErrorForClient(outcome!, nonOwner)).toBe(CONTACT_FAILURE_TEXT);

    const dedupe = new Map([
      [
        "chat:wait-owner-run",
        {
          ...dedupeEntry,
          payload: { runId: "wait-owner-run", status: "error", summary: raw },
          error: { code: "UNAVAILABLE", message: raw },
        },
      ],
    ]);
    const waitContext = {
      dedupe,
      chatAbortControllers: new Map(),
    };
    const callWait = async (runId: string, client: unknown) => {
      const respond = vi.fn();
      await agentHandlers["agent.wait"]({
        params: { runId, timeoutMs: 50 },
        respond: respond as never,
        context: waitContext as never,
        client: client as never,
        req: { type: "req", id: "req-wait", method: "agent.wait" },
        isWebchatConnect: () => false,
      });
      expect(respond.mock.calls[0]?.[0]).toBe(true);
      return respond.mock.calls[0]?.[1] as Record<string, unknown>;
    };

    expect((await callWait("wait-owner-run", owner)).error).toBe(raw);
    expect((await callWait("wait-owner-run", nonOwner)).error).toBe(CONTACT_FAILURE_TEXT);
  });

  it("keeps scheduled-task chat error posts intact for owners while redacting them across transcript, broadcast, sandboxed history, and preview for non-owners", () => {
    const raw =
      "ModelFallbackFailureError: All models failed (1): openai-codex/gpt-6.3-astra: Work (openai-codex:work) rate limited (rate_limit)";
    const post = buildCronChatPost({
      job: { id: "job-chat-1", name: "Morning briefing", delivery: { mode: "chat" } },
      run: { status: "error", error: raw },
      runAtMs: 1_700_000_000_000,
    });
    expect(post?.text).toContain("openai-codex:work");
    expect(post?.marker.ownerFailure).toBe(true);

    const owner = makeClient("operator", ["operator.admin"]).client;
    const nonOwner = makeClient("operator", ["operator.read"]).client;
    const markedRow = {
      role: "assistant",
      content: [{ type: "text", text: post!.text }],
      playerOneScheduledTask: post!.marker,
    };
    const legacyRow = {
      role: "assistant",
      content: [{ type: "text", text: post!.text }],
      playerOneScheduledTask: {
        jobId: "job-chat-1",
        jobName: "Morning briefing",
        runAtMs: 1_700_000_000_000,
        status: "error",
      },
    };

    expect(JSON.stringify(filterMessagesForClient([markedRow, legacyRow], owner))).toContain("openai-codex:work");
    const nonOwnerRows = filterMessagesForClient([markedRow, legacyRow], nonOwner) as Array<{
      content: Array<{ text: string }>;
    }>;
    expect(JSON.stringify(nonOwnerRows)).not.toContain("openai-codex:work");
    expect(nonOwnerRows[0]?.content[0]?.text).toBe(`"Morning briefing" did not finish: ${CONTACT_FAILURE_TEXT}`);
    expect(nonOwnerRows[1]?.content[0]?.text).toBe(`"Morning briefing" did not finish: ${CONTACT_FAILURE_TEXT}`);

    const broadcastRedacted = redactBroadcastEventForNonOwner("session.message", {
      sessionKey: "agent:main:main",
      message: markedRow,
    });
    expect(broadcastRedacted.changed).toBe(true);
    expect(JSON.stringify(broadcastRedacted.payload)).not.toContain("openai-codex:work");

    const sandboxed = historyForSandboxedReader([markedRow], (text) => text);
    expect(JSON.stringify(sandboxed)).not.toContain("openai-codex:work");

    expect(redactScheduledTaskFailureTextForNonOwner(post!.text)).toBe(
      `"Morning briefing" did not finish: ${CONTACT_FAILURE_TEXT}`,
    );
    expect(redactScheduledTaskFailureTextForNonOwner("Ordinary preview text")).toBe("Ordinary preview text");

    const dir = mkdtempSync(join(tmpdir(), "preview-vis-"));
    try {
      const sessionFile = join(dir, "session-1.jsonl");
      writeFileSync(sessionFile, `${JSON.stringify({ type: "message", message: markedRow })}\n`, "utf8");
      const ownerPreview = readSessionPreviewItemsFromTranscript(
        "session-1",
        undefined,
        sessionFile,
        undefined,
        5,
        400,
        {
          ownerVisibility: true,
        },
      );
      expect(ownerPreview[0]?.text).toContain("openai-codex:work");
      const nonOwnerPreview = readSessionPreviewItemsFromTranscript(
        "session-1",
        undefined,
        sessionFile,
        undefined,
        5,
        400,
        { ownerVisibility: false },
      );
      expect(nonOwnerPreview[0]?.text).toBe(`"Morning briefing" did not finish: ${CONTACT_FAILURE_TEXT}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts unmarked lifecycle model-walk errors and rawError-only system entries for non-owners", () => {
    const raw = "All models failed (1): openai-codex/gpt-6.3-astra: Work (openai-codex:work) rate limited (rate_limit)";
    const owner = makeClient("operator", ["operator.admin"]).client;
    const nonOwner = makeClient("operator", ["operator.read"]).client;

    const unmarkedLifecycle = redactBroadcastEventForNonOwner("agent", {
      runId: "run-unmarked",
      stream: "lifecycle",
      data: { phase: "error", error: raw, rawError: raw },
    });
    expect(unmarkedLifecycle.changed).toBe(true);
    expect(unmarkedLifecycle.payload).toMatchObject({
      data: { phase: "error", error: CONTACT_FAILURE_TEXT },
    });
    expect((unmarkedLifecycle.payload as { data?: Record<string, unknown> }).data).not.toHaveProperty("rawError");

    const ordinaryLifecycle = redactBroadcastEventForNonOwner("agent", {
      runId: "run-ordinary",
      stream: "lifecycle",
      data: { phase: "error", error: "network timeout" },
    });
    expect(ordinaryLifecycle.changed).toBe(false);

    const rawOnlySystemEntry = {
      role: "user",
      content: `[system] ${raw}`,
      provenance: { kind: "internal_system" },
      playerOneSystem: {
        type: "rate-limit",
        severity: "warn",
        data: { rawError: raw, provider: "openai-codex" },
      },
    };
    expect(JSON.stringify(filterMessagesForClient([rawOnlySystemEntry], owner))).toContain("openai-codex:work");
    const nonOwnerFiltered = filterMessagesForClient([rawOnlySystemEntry], nonOwner);
    expect(JSON.stringify(nonOwnerFiltered)).not.toContain("openai-codex:work");
    expect(JSON.stringify(nonOwnerFiltered)).toContain(CONTACT_FAILURE_TEXT);
  });

  it("filters hidden model-walk rows before session_index.search limit and redacts firstText search and team reads", async () => {
    const raw =
      '"Morning" did not finish: ModelFallbackFailureError: All models failed (1): openai-codex/gpt-6.3-astra: Work (openai-codex:work) rate limited (rate_limit).';
    const owner = makeClient("operator", ["operator.admin"]).client;
    const nonOwner = makeClient("operator", ["operator.write"]).client;
    const dir = mkdtempSync(join(tmpdir(), "idx-vis-"));
    try {
      setPlayerOneDbPathForTests(join(dir, "1p.db"));
      const db = getPlayerOneDb();
      const insert = db.prepare(
        `INSERT INTO session_index (
          sessionKey, sessionId, agentId, title, kind, firstText, lastText, messageCount,
          leadKey, rootKey, depth, chatKind, createdAt, updatedAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insert.run(
        "agent:main:aa:hidden-newer",
        "s-hidden",
        "main",
        "Morning",
        "direct",
        raw,
        raw,
        1,
        null,
        "agent:main:aa:hidden-newer",
        0,
        "chat",
        "2026-12-24T12:00:00.000Z",
        "2026-12-24T12:00:00.000Z",
      );
      insert.run(
        "agent:main:aa:visible-older",
        "s-visible",
        "main",
        "openai-codex:work notes",
        "direct",
        "Regular opening message",
        "Regular reply",
        2,
        null,
        "agent:main:aa:visible-older",
        0,
        "chat",
        "2026-12-24T11:00:00.000Z",
        "2026-12-24T11:00:00.000Z",
      );

      // Direct sessionIndexSearch for owner returns newest matching row (limit 1).
      expect(sessionIndexSearch("openai-codex:work", { limit: 1 }).map((r) => r.sessionKey)).toEqual([
        "agent:main:aa:hidden-newer",
      ]);

      // Non-owner session_index.search with limit 1 must filter before pagination so the visible row fills slot 1.
      const callIdx = async (
        method: "session_index.search" | "session_team.get" | "session_team.tree",
        params: Record<string, unknown>,
        client: unknown,
      ) => {
        const respond = vi.fn();
        await sessionIndexHandlers[method]({
          params,
          respond: respond as never,
          context: {} as never,
          client: client as never,
          req: { type: "req", id: "req-idx", method },
          isWebchatConnect: () => false,
        });
        expect(respond.mock.calls[0]?.[0]).toBe(true);
        return respond.mock.calls[0]?.[1] as Record<string, unknown>;
      };

      const nonOwnerSearch = await callIdx("session_index.search", { query: "openai-codex:work", limit: 1 }, nonOwner);
      expect((nonOwnerSearch.sessions as Array<{ sessionKey: string }>).map((s) => s.sessionKey)).toEqual([
        "agent:main:aa:visible-older",
      ]);
      const ownerSearch = await callIdx("session_index.search", { query: "openai-codex:work", limit: 1 }, owner);
      expect((ownerSearch.sessions as Array<{ sessionKey: string }>).map((s) => s.sessionKey)).toEqual([
        "agent:main:aa:hidden-newer",
      ]);

      // firstText search for non-owners must not match raw hidden model-walk text (plain or regex).
      expect(sessionKeysMatchingFirstText("openai-codex:work")).toContain("agent:main:aa:hidden-newer");
      expect(
        sessionKeysMatchingFirstText("openai-codex:work", {
          transformText: redactScheduledTaskFailureTextForNonOwner,
        }),
      ).not.toContain("agent:main:aa:hidden-newer");
      expect(
        sessionKeysMatchingFirstText("openai-codex:work", {
          regex: true,
          transformText: redactScheduledTaskFailureTextForNonOwner,
        }),
      ).not.toContain("agent:main:aa:hidden-newer");

      // session_team.get and session_team.tree keep full firstText for owners and redact it for non-owners.
      const ownerTeam = await callIdx("session_team.get", { sessionKey: "agent:main:aa:hidden-newer" }, owner);
      expect(JSON.stringify(ownerTeam)).toContain("openai-codex:work");
      const nonOwnerTeam = await callIdx("session_team.get", { sessionKey: "agent:main:aa:hidden-newer" }, nonOwner);
      expect(JSON.stringify(nonOwnerTeam)).not.toContain("openai-codex:work");
      expect(JSON.stringify(nonOwnerTeam)).toContain(CONTACT_FAILURE_TEXT);

      const ownerTree = await callIdx("session_team.tree", { rootKey: "agent:main:aa:hidden-newer" }, owner);
      expect(JSON.stringify(ownerTree)).toContain("openai-codex:work");
      const nonOwnerTree = await callIdx("session_team.tree", { rootKey: "agent:main:aa:hidden-newer" }, nonOwner);
      expect(JSON.stringify(nonOwnerTree)).not.toContain("openai-codex:work");
      expect(JSON.stringify(nonOwnerTree)).toContain(CONTACT_FAILURE_TEXT);
    } finally {
      closePlayerOneDb();
      setPlayerOneDbPathForTests(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("filters debug.session.read entries and counts for non-owners while keeping full transcript for owners", async () => {
    const raw =
      "ModelFallbackFailureError: All models failed (1): openai-codex/gpt-6.3-astra: Work (openai-codex:work) rate limited (rate_limit)";
    const owner = makeClient("operator", ["operator.admin"]).client;
    const nonOwner = makeClient("operator", ["operator.read"]).client;
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    const dir = mkdtempSync(join(tmpdir(), "debug-read-vis-"));
    try {
      process.env.PLAYER_ONE_STATE_DIR = dir;
      const sessionsDir = join(dir, "agents", "main", "sessions");
      mkdirSync(sessionsDir, { recursive: true });
      const post = buildCronChatPost({
        job: { id: "job-dbg-1", name: "Morning", delivery: { mode: "chat" } },
        run: { status: "error", error: raw },
        runAtMs: 1_700_000_000_000,
      });
      const rows = [
        { type: "message", message: { role: "user", content: "Hello" } },
        { type: "message", message: makeNoAnswerMessage({ cardOnly: true }) },
        { type: "message", message: makeNoAnswerMessage() },
        {
          type: "message",
          message: {
            role: "user",
            content: `[system] Your message was not delivered (last error: ${raw}).`,
            provenance: { kind: "internal_system" },
            playerOneSystem: { type: "team-chat-undelivered", severity: "warn", data: { source: "session-input" } },
          },
        },
        {
          type: "message",
          message: {
            role: "assistant",
            content: [{ type: "text", text: post!.text }],
            playerOneScheduledTask: post!.marker,
          },
        },
        {
          type: "message",
          message: {
            role: "user",
            content: `Subagent failed: ${raw}`,
            provenance: { kind: "inter_session", sourceTool: "subagent_announce" },
          },
        },
      ];
      writeFileSync(
        join(sessionsDir, "sess-debug-1.jsonl.deleted.1"),
        `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`,
        "utf8",
      );

      const callDebug = async (client: unknown) => {
        const respond = vi.fn();
        await debugHandlers["debug.session.read"]({
          params: { sessionKey: "agent:main:aa:dbg-1", sessionId: "sess-debug-1" },
          respond: respond as never,
          context: { logGateway: { warn: vi.fn() } } as never,
          client: client as never,
          req: { type: "req", id: "req-dbg", method: "debug.session.read" },
          isWebchatConnect: () => false,
        });
        expect(respond.mock.calls[0]?.[0]).toBe(true);
        return respond.mock.calls[0]?.[1] as Record<string, unknown>;
      };

      const ownerRead = await callDebug(owner);
      expect(ownerRead.totalMessages).toBe(6);
      expect(JSON.stringify(ownerRead.messages)).toContain("openai-codex:work");
      expect(JSON.stringify(ownerRead.messages)).toContain("Work Pool");

      const nonOwnerRead = await callDebug(nonOwner);
      expect(nonOwnerRead.totalMessages).toBe(5);
      expect((nonOwnerRead.messages as unknown[]).length).toBe(5);
      const nonOwnerSerialized = JSON.stringify(nonOwnerRead.messages);
      expect(nonOwnerSerialized).toContain(CONTACT_FAILURE_TEXT);
      expect(nonOwnerSerialized).not.toContain("openai-codex:work");
      expect(nonOwnerSerialized).not.toContain("Work Pool");
      expect(nonOwnerSerialized).not.toContain("Spare");
      expect(nonOwnerSerialized).not.toContain('"noAnswer"');
      expect(nonOwnerSerialized).not.toContain('"cardOnly"');
    } finally {
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts firstLine in arc.tree for non-owners while keeping it for owners", async () => {
    const raw =
      '"Morning" did not finish: ModelFallbackFailureError: All models failed (1): openai-codex/gpt-6.3-astra: Work (openai-codex:work) rate limited (rate_limit).';
    const owner = makeClient("operator", ["operator.admin"]).client;
    const nonOwner = makeClient("operator", ["operator.read"]).client;
    const { deps } = await liveDeps([], {
      rows: [
        teamRow("agent:main:main", {
          displayName: "Morning",
          firstText: raw,
          status: "done",
          lastActiveAt: "2026-12-24T12:00:00.000Z",
          messageCount: 1,
        }),
      ],
    });
    const handlers = createArcLiveHandlers(() => deps);

    const callArcTree = async (client: unknown) => {
      const respond = vi.fn();
      await handlers["arc.tree"]({
        params: { sessionKey: "agent:main:main" },
        respond: respond as never,
        context: {} as never,
        client: client as never,
        req: { type: "req", id: "req-arc", method: "arc.tree" },
        isWebchatConnect: () => false,
      });
      expect(respond.mock.calls[0]?.[0]).toBe(true);
      return respond.mock.calls[0]?.[1] as { sessions: Array<{ firstLine: string | null }> };
    };

    const ownerTree = await callArcTree(owner);
    expect(ownerTree.sessions[0]?.firstLine).toContain("ModelFallbackFailureError");
    expect(ownerTree.sessions[0]?.firstLine).toContain("Work");

    const nonOwnerTree = await callArcTree(nonOwner);
    expect(nonOwnerTree.sessions[0]?.firstLine).toBe(`"Morning" did not finish: ${CONTACT_FAILURE_TEXT}`);
    expect(nonOwnerTree.sessions[0]?.firstLine).not.toContain("Work");
    expect(nonOwnerTree.sessions[0]?.firstLine).not.toContain("ModelFallbackFailureError");
  });

  it("redacts model-walk lastError in chat.deliveryStatus and userPrompt in observe.session.get for non-owners", async () => {
    const raw =
      "ModelFallbackFailureError: All models failed (1): openai-codex/gpt-6.3-astra: Work (openai-codex:work) rate limited (rate_limit)";
    const owner = makeClient("operator", ["operator.admin"]).client;
    const nonOwnerRead = makeClient("operator", ["operator.read"]).client;
    const nonOwnerWrite = makeClient("operator", ["operator.write"]).client;

    const deliveryStatus = vi.fn(({ idempotencyKey }: { idempotencyKey: string }) => ({
      status: "queued" as const,
      deliveryId: "del-1",
      attempts: 1,
      lastError: idempotencyKey === "idem-walk" ? raw : "network timeout",
    }));
    setGatewaySessionInputRuntime({ deliveryStatus } as never);
    try {
      const callStatus = async (idempotencyKey: string, client: unknown) => {
        const respond = vi.fn();
        await chatAppendHandlers["chat.deliveryStatus"]({
          params: { sessionKey: "agent:main:main", idempotencyKey },
          respond: respond as never,
          context: {} as never,
          client: client as never,
          req: { type: "req", id: "req-ds", method: "chat.deliveryStatus" },
          isWebchatConnect: () => false,
        });
        expect(respond.mock.calls[0]?.[0]).toBe(true);
        return respond.mock.calls[0]?.[1] as { lastError?: string };
      };

      expect((await callStatus("idem-walk", owner)).lastError).toBe(raw);
      expect((await callStatus("idem-walk", nonOwnerRead)).lastError).toBe(CONTACT_FAILURE_TEXT);
      expect((await callStatus("idem-other", nonOwnerRead)).lastError).toBe("network timeout");
    } finally {
      clearGatewaySessionInputRuntime();
    }

    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    const dir = mkdtempSync(join(tmpdir(), "observe-vis-"));
    try {
      process.env.PLAYER_ONE_STATE_DIR = dir;
      setRuntimeConfigSnapshot({ diagnostics: { promptCapture: true } } as never);
      const captureDir = join(dir, "agents", "main", "prompt-capture");
      mkdirSync(captureDir, { recursive: true });
      writeFileSync(
        join(captureDir, "latest.json"),
        JSON.stringify({
          systemPrompt: "sys",
          userPrompt: `[system] last error: ${raw}`,
          historyCount: 1,
          provider: "openai",
          model: "gpt",
          imagesCount: 0,
          tools: [],
          capturedAt: Date.now(),
          sessionKey: "agent:main:main",
        }),
        "utf8",
      );

      const callObserve = async (client: unknown) => {
        const respond = vi.fn();
        await observeHandlers["observe.session.get"]({
          params: { agentId: "main", fileHash: "__latest__" },
          respond: respond as never,
          context: {} as never,
          client: client as never,
          req: { type: "req", id: "req-obs", method: "observe.session.get" },
          isWebchatConnect: () => false,
        });
        expect(respond.mock.calls[0]?.[0]).toBe(true);
        return respond.mock.calls[0]?.[1] as { capture: { userPrompt: string } };
      };

      expect((await callObserve(owner)).capture.userPrompt).toContain("openai-codex:work");
      expect((await callObserve(nonOwnerWrite)).capture.userPrompt).toBe(CONTACT_FAILURE_TEXT);
    } finally {
      clearRuntimeConfigSnapshot();
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts scheduled-task and model-walk failures in readonly share snapshots and non-owner voice context", () => {
    const raw =
      "ModelFallbackFailureError: All models failed (1): openai-codex/gpt-6.3-astra: Work (openai-codex:work) rate limited (rate_limit)";
    const post = buildCronChatPost({
      job: { id: "job-share-1", name: "Morning", delivery: { mode: "chat" } },
      run: { status: "error", error: raw },
      runAtMs: 1_700_000_000_000,
    });
    const scheduledRow = {
      role: "assistant",
      content: [{ type: "text", text: post!.text }],
      playerOneScheduledTask: post!.marker,
    };
    const subagentRow = {
      role: "user",
      content: `Subagent failed: ${raw}`,
      provenance: { kind: "inter_session", sourceTool: "subagent_announce" },
    };

    const built = buildReadonlyItems(
      [scheduledRow, subagentRow],
      { agentMessages: "show", agentName: "Main" },
      { mask: (text) => text, agentNameOf: (id) => id },
    );
    const builtJson = JSON.stringify(built.items);
    expect(builtJson).toContain(CONTACT_FAILURE_TEXT);
    expect(builtJson).not.toContain("openai-codex:work");

    const transcriptText = `${JSON.stringify({ id: "e1", type: "message", message: scheduledRow })}\n`;
    const ownerVoice = recentChatFromTranscript(transcriptText, { ownerVisibility: true });
    expect(JSON.stringify(ownerVoice.messages)).toContain("openai-codex:work");
    const nonOwnerVoice = recentChatFromTranscript(transcriptText, { ownerVisibility: false });
    expect(JSON.stringify(nonOwnerVoice.messages)).toContain(CONTACT_FAILURE_TEXT);
    expect(JSON.stringify(nonOwnerVoice.messages)).not.toContain("openai-codex:work");
  });

  it("filters owner-only failures in sessions_history, sessions_list, debug_session_read, and session_digest for non-owner callers", async () => {
    const raw =
      "ModelFallbackFailureError: All models failed (1): openai-codex/gpt-6.3-astra: Work (openai-codex:work) rate limited (rate_limit)";
    const post = buildCronChatPost({
      job: { id: "job-tool-1", name: "Morning", delivery: { mode: "chat" } },
      run: { status: "error", error: raw },
      runAtMs: 1_700_000_000_000,
    });
    const scheduledRow = {
      role: "assistant",
      content: [{ type: "text", text: post!.text }],
      playerOneScheduledTask: post!.marker,
    };
    const regularFailure = makeNoAnswerMessage();
    const cardOnlyFailure = makeNoAnswerMessage({ cardOnly: true });

    const callGateway = vi.fn(async () => ({
      messages: [cardOnlyFailure, regularFailure, scheduledRow],
    }));

    const ownerHistory = createSessionsHistoryTool({
      agentSessionKey: "agent:main:main",
      senderIsOwner: true,
      callGateway: callGateway as never,
    });
    const ownerHistResult = await ownerHistory.execute("c1", {
      sessionKey: "agent:main:main",
      format: "json",
    });
    expect(JSON.stringify(ownerHistResult)).toContain("openai-codex:work");

    const nonOwnerHistory = createSessionsHistoryTool({
      agentSessionKey: "agent:main:main",
      senderIsOwner: false,
      callGateway: callGateway as never,
    });
    const nonOwnerHistResult = await nonOwnerHistory.execute("c2", {
      sessionKey: "agent:main:main",
      format: "json",
    });
    const nonOwnerHistJson = JSON.stringify(nonOwnerHistResult);
    expect(nonOwnerHistJson).toContain(CONTACT_FAILURE_TEXT);
    expect(nonOwnerHistJson).not.toContain("openai-codex:work");
    expect(nonOwnerHistJson).not.toContain("Work Pool");
    expect(nonOwnerHistJson).not.toContain('"noAnswer"');

    const ownerTarget = {
      row: { key: "agent:main:main", kind: "other" as const, channel: "webchat" },
      resolvedKey: "agent:main:main",
      publicChat: false,
    };
    await attachRecentMessages({
      targets: [ownerTarget],
      messageLimit: 5,
      callGateway: callGateway as never,
    });
    expect(JSON.stringify(ownerTarget.row)).toContain("openai-codex:work");

    const nonOwnerTarget = {
      row: { key: "agent:main:main", kind: "other" as const, channel: "webchat" },
      resolvedKey: "agent:main:main",
      publicChat: false,
    };
    await attachRecentMessages({
      targets: [nonOwnerTarget],
      messageLimit: 5,
      callGateway: callGateway as never,
      nonOwnerReader: true,
    });
    const nonOwnerListJson = JSON.stringify(nonOwnerTarget.row);
    expect(nonOwnerListJson).toContain(CONTACT_FAILURE_TEXT);
    expect(nonOwnerListJson).not.toContain("openai-codex:work");
    expect(nonOwnerListJson).not.toContain('"noAnswer"');

    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    const dir = mkdtempSync(join(tmpdir(), "tools-vis-"));
    try {
      process.env.PLAYER_ONE_STATE_DIR = dir;
      const sessionsDir = join(dir, "agents", "main", "sessions");
      mkdirSync(sessionsDir, { recursive: true });
      const transcriptPath = join(sessionsDir, "sess-tool-1.jsonl");
      writeFileSync(
        transcriptPath,
        [
          { type: "message", message: { role: "user", content: "Hello" } },
          { type: "message", message: cardOnlyFailure },
          { type: "message", message: regularFailure },
          { type: "message", message: scheduledRow },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
        "utf8",
      );

      const ownerDebugTool = createDebugSessionReadTool("main", { senderIsOwner: true });
      const ownerDebugOut = await ownerDebugTool.execute("d1", { transcriptFile: transcriptPath });
      expect(JSON.stringify(ownerDebugOut)).toContain("openai-codex:work");

      const nonOwnerDebugTool = createDebugSessionReadTool("main", { senderIsOwner: false });
      const nonOwnerDebugOut = await nonOwnerDebugTool.execute("d2", { transcriptFile: transcriptPath });
      const nonOwnerDebugJson = JSON.stringify(nonOwnerDebugOut);
      expect(nonOwnerDebugJson).toContain(CONTACT_FAILURE_TEXT);
      expect(nonOwnerDebugJson).not.toContain("openai-codex:work");
      expect(nonOwnerDebugJson).not.toContain('"noAnswer"');
      expect(nonOwnerDebugJson).not.toContain('"cardOnly"');

      const ownerDigestTool = createSessionDigestTool("agent:main:main", "main", { senderIsOwner: true });
      const ownerDigestOut = await ownerDigestTool.execute("s1", { transcriptFile: transcriptPath });
      expect(JSON.stringify(ownerDigestOut)).toContain("openai-codex:work");

      const nonOwnerDigestTool = createSessionDigestTool("agent:main:main", "main", { senderIsOwner: false });
      const nonOwnerDigestOut = await nonOwnerDigestTool.execute("s2", { transcriptFile: transcriptPath });
      const nonOwnerDigestJson = JSON.stringify(nonOwnerDigestOut);
      expect(nonOwnerDigestJson).toContain(CONTACT_FAILURE_TEXT);
      expect(nonOwnerDigestJson).not.toContain("openai-codex:work");
    } finally {
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("strips waiting.account and account profile metadata from debug.session.read meta for non-owners", async () => {
    const owner = makeClient("operator", ["operator.admin"]).client;
    const nonOwner = makeClient("operator", ["operator.read"]).client;
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    const dir = mkdtempSync(join(tmpdir(), "debug-meta-vis-"));
    try {
      process.env.PLAYER_ONE_STATE_DIR = dir;
      const sessionsDir = join(dir, "agents", "main", "sessions");
      mkdirSync(sessionsDir, { recursive: true });
      const transcriptPath = join(sessionsDir, "sess-meta-1.jsonl");
      writeFileSync(
        transcriptPath,
        `${JSON.stringify({ id: "m1", type: "message", message: { role: "user", content: "Hello" } })}\n`,
        "utf8",
      );
      writeFileSync(
        join(sessionsDir, "sessions.json"),
        JSON.stringify({
          "agent:main:aa:meta-1": {
            sessionId: "sess-meta-1",
            sessionFile: transcriptPath,
            status: "waiting",
            waiting: {
              until: Date.now() + 60_000,
              since: Date.now() - 5_000,
              reason: "all-accounts-resting",
              account: "work-owner@example.com",
            },
            authProfileOverride: "openai-codex:work-owner",
            authProfileOverrideSource: "auto",
            poolId: "pool-work",
            lastTurn: {
              sessionId: "sess-meta-1",
              request: { authProfileId: "openai-codex:work-owner" },
              turn: { authProfileId: "openai-codex:work-owner", routeAccount: "openai-codex:work-owner" },
            },
          },
        }),
        "utf8",
      );

      const callDebug = async (client: unknown) => {
        const respond = vi.fn();
        await debugHandlers["debug.session.read"]({
          params: { sessionKey: "agent:main:aa:meta-1" },
          respond: respond as never,
          context: { logGateway: { warn: vi.fn() } } as never,
          client: client as never,
          req: { type: "req", id: "req-meta", method: "debug.session.read" },
          isWebchatConnect: () => false,
        });
        expect(respond.mock.calls[0]?.[0]).toBe(true);
        return respond.mock.calls[0]?.[1] as { meta?: Record<string, unknown> };
      };

      const ownerRead = await callDebug(owner);
      expect(JSON.stringify(ownerRead.meta)).toContain("work-owner@example.com");
      expect(JSON.stringify(ownerRead.meta)).toContain("openai-codex:work-owner");

      const nonOwnerRead = await callDebug(nonOwner);
      const nonOwnerMeta = nonOwnerRead.meta as Record<string, unknown>;
      expect(nonOwnerMeta?.waiting).toMatchObject({ reason: "all-accounts-resting" });
      expect(nonOwnerMeta?.waiting).not.toHaveProperty("account");
      expect(JSON.stringify(nonOwnerMeta)).not.toContain("work-owner@example.com");
      expect(JSON.stringify(nonOwnerMeta)).not.toContain("openai-codex:work-owner");
      expect(JSON.stringify(nonOwnerMeta)).not.toContain("pool-work");
    } finally {
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects software platform-caller sessions and their harness descendants in insideSessionPassesOn", () => {
    const softwareKey = "agent:main:software:11111111-1111-4111-8111-111111111111";
    const deps = {
      isHosted: () => false,
      isLocalAgent: () => true,
      isSharedChat: () => false,
      isContactsChat: () => false,
      leadOf: (key: string) => (key === "agent:claude:acp:child-1" ? softwareKey : undefined),
    };
    expect(insideSessionPassesOn("agent:main:dashboard:own", deps)).toBe(true);
    expect(insideSessionPassesOn(softwareKey, deps)).toBe(false);
    expect(insideSessionPassesOn("agent:claude:acp:child-1", deps)).toBe(false);
  });
});
