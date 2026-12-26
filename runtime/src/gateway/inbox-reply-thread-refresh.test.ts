import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGatewaySessionInputDeliveryService } from "../agents/session-input/gateway.js";
import { createSessionInputQueueStore } from "../agents/session-input/store.js";
import { resetOperatorConversationStateForTests } from "../channels/operator/conversation-state.js";
import type { InboxThreadMessage } from "../channels/operator/inbox-conversation-contract.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  replyToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "../channels/operator/registry.js";
import { installOperatorChatBridge } from "../channels/operator/request-entries.js";
import {
  clearNotificationChannelsForTests,
  createWebUiNotificationChannel,
  registerNotificationChannel,
} from "../notifications/index.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import type { SubagentRunParams } from "../plugins/runtime/types.js";
import { appendAttachmentManifestToText } from "../sessions/chat-attachment-manifest-codec.js";
import { createInboxReplyBridge } from "./inbox-reply-bridge.js";
import { refreshInboxReplyThread } from "./inbox-reply-thread-refresh.js";

vi.mock("./session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-utils.js")>()),
  loadSessionEntry: (sessionKey: string) => ({
    cfg: { agents: { list: [{ id: "alpha", default: true }] } },
    entry: { sessionId: "sid-alpha" },
    canonicalKey: sessionKey,
    storePath: "missing-sessions.db",
  }),
}));

const CHAT = "agent:alpha:aa:chat-1";
const FIRST = "inbox-reply:first";
const SECOND = "inbox-reply:second";
const ATTACHMENT = {
  workspaceId: "ws-1",
  path: "docs/quote.pdf",
  fileName: "quote.pdf",
  mimeType: "application/pdf",
  size: 1234,
};

let tempDir: string;
let cleanups: Array<() => void>;

beforeEach(() => {
  tempDir = realpathSync(mkdtempSync(join(tmpdir(), "player-one-inbox-refresh-")));
  setOrchestrationDbPathForTests(join(tempDir, "orchestration.db"));
  setPlayerOneDbPathForTests(join(tempDir, "player-one.db"));
  getOrchestrationDb();
  resetOperatorConversationStateForTests();
  clearNotificationChannelsForTests();
  registerNotificationChannel(
    createWebUiNotificationChannel({ emitAlert: () => undefined, hasConnectedBrowser: () => false }),
  );
  setOperatorConfigReader(() => ({
    channels: {},
    routing: { default: ["in-app"], normal: ["in-app"], urgent: ["in-app"], low: ["in-app"] },
  }));
  setOperatorOutboundSender(async () => ({ ok: true }));
  cleanups = [];
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
  stopOperatorDeadlineTimer();
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
  resetOperatorConversationStateForTests();
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(tempDir, { recursive: true, force: true });
});

function message(role: "operator" | "agent", text: string): InboxThreadMessage {
  return { id: `${role}:${text}`, role, at: new Date().toISOString(), runId: "run", parts: [{ type: "text", text }] };
}

/** The real registry, bridge and queue; only the runs and the transcripts are stand-ins. */
function setup(options: { refresh?: typeof refreshInboxReplyThread } = {}) {
  const runs: SubagentRunParams[] = [];
  const transcripts = new Map<string, InboxThreadMessage[]>();
  const warn = vi.fn();
  let endFirstTurn: () => void = () => {};
  const firstTurn = new Promise<void>((resolve) => {
    endFirstTurn = resolve;
  });
  const service = createGatewaySessionInputDeliveryService({
    store: createSessionInputQueueStore(getPlayerOneDb()),
    logger: { warn },
    subagent: {
      waitForRun: vi.fn(async ({ runId }: { runId: string }) => {
        if (runId === runs[0]?.idempotencyKey) {
          await firstTurn;
        }
        return { status: "ok" as const };
      }),
    },
    runFromStoredAuthority: vi.fn(async (params: SubagentRunParams) => {
      runs.push(params);
      return { runId: String(params.idempotencyKey) };
    }),
    prepareAttachments: vi.fn(async ({ message: text }: { message: string }) => ({
      agentId: "alpha",
      message: text,
      attachments: [],
    })),
    completeAttachmentPreparation: vi.fn(async () => undefined),
    refreshInboxThread: options.refresh ?? refreshInboxReplyThread,
  });
  const bridge = createInboxReplyBridge({
    deliverSessionInput: (params) => service.deliver(params),
    readRunDispatchId: (deliveryId) => service.readRunDispatchIdForGateway(deliveryId),
  });
  const uninstall = installOperatorChatBridge({
    appendPassive: async () => {},
    deliverTurn: async () => {},
    deliverReplyTurn: bridge.deliverReplyTurn,
    resolveReplySession: async () => ({
      ok: true,
      sessionKey: CHAT,
      sessionId: "sid-alpha",
      changed: false,
      createdFresh: false,
    }),
    readThreadTurn: async (pointer) => transcripts.get(pointer.userMessageId) ?? [],
    chatTitle: () => "Alpha Chat",
  });
  service.start();
  cleanups.push(() => {
    endFirstTurn();
    service.stop();
    uninstall();
  });
  return { runs, transcripts, warn, endFirstTurn };
}

async function ask(context?: string): Promise<string> {
  const asked = await askOperator({
    question: "Which supplier?",
    ...(context ? { context } : {}),
    source: { kind: "agent", agentId: "alpha", sessionKey: CHAT },
  });
  return asked.requestId;
}

async function reply(requestId: string, idempotencyKey: string, text: string, attachments?: [typeof ATTACHMENT]) {
  const result = await replyToOperatorRequest({
    requestId,
    message: text,
    via: "in-app",
    idempotencyKey,
    ...(attachments ? { attachments } : {}),
  });
  expect(result.ok).toBe(true);
}

/** Two replies, the second sent while the first one's turn is still answering; returns the second turn's params. */
async function secondTurn(
  harness: ReturnType<typeof setup>,
  options: { context?: string; attachments?: [typeof ATTACHMENT]; readableWhenQueued?: boolean } = {},
): Promise<SubagentRunParams> {
  const { runs, transcripts, endFirstTurn } = harness;
  const requestId = await ask(options.context);
  await reply(requestId, FIRST, "Which is cheaper?");
  await vi.waitFor(() => expect(runs).toHaveLength(1));
  if (options.readableWhenQueued !== false) {
    transcripts.set(FIRST, [message("operator", "Which is cheaper?")]);
  }
  await reply(requestId, SECOND, "And which is faster?", options.attachments);
  transcripts.set(FIRST, [message("operator", "Which is cheaper?"), message("agent", "Northwind, by a tenth.")]);
  transcripts.set(SECOND, [message("operator", "And which is faster?")]);
  expect(runs).toHaveLength(1);
  endFirstTurn();
  await vi.waitFor(() => expect(runs).toHaveLength(2));
  return runs[1];
}

const THREAD = ["Recent inbox thread:", "- Operator: Which is cheaper?", "- Agent: Northwind, by a tenth."].join("\n");

describe("an inbox reply that waited behind the turn before it", () => {
  it("carries the answer that turn gave, and not itself", async () => {
    const run = await secondTurn(setup());
    const text = run.inputSystemEntry?.text ?? "";
    expect(text).toContain(`${THREAD}\nThe operator replied `);
    expect(text.split("Recent inbox thread:")).toHaveLength(2);
    expect(text).not.toContain("- Operator: And which is faster?");
    expect(text.endsWith("Operator reply: And which is faster?")).toBe(true);
  });

  it("gets a thread when none could be read at the time it was queued", async () => {
    const run = await secondTurn(setup(), { readableWhenQueued: false });
    expect(run.inputSystemEntry?.text).toContain(`${THREAD}\nThe operator replied `);
  });

  it("carries the answer when it brings a file", async () => {
    const workspace = join(tempDir, "ws-1");
    mkdirSync(join(workspace, "docs"), { recursive: true });
    writeFileSync(join(workspace, "docs", "quote.pdf"), Buffer.alloc(ATTACHMENT.size, 1));
    const now = new Date().toISOString();
    getOrchestrationDb()
      .prepare(
        `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt, agentId, kind)
         VALUES ('ws-1', 'ws-1', 'ws-1', NULL, ?, 0, ?, ?, 'alpha', 'agent')`,
      )
      .run(workspace, now, now);
    const run = await secondTurn(setup(), { attachments: [ATTACHMENT] });
    expect(run.inputSystemEntry).toBeUndefined();
    expect(run.message).toBe(appendAttachmentManifestToText("And which is faster?", [ATTACHMENT]));
    expect(run.extraSystemPrompt).toContain(`${THREAD}\nThe operator replied `);
  });

  it("leaves the same heading in the entry's own text alone", async () => {
    const context = "Recent inbox thread:\n- this line is the question's own";
    const run = await secondTurn(setup(), { context });
    const text = run.inputSystemEntry?.text ?? "";
    expect(text).toContain(`Ask: ${context}`);
    expect(text).toContain(`${THREAD}\nThe operator replied `);
  });

  it("still runs, with its thread as queued, when the thread cannot be read again", async () => {
    const harness = setup({
      refresh: async () => {
        throw new Error("unreadable");
      },
    });
    const run = await secondTurn(harness);
    const text = run.inputSystemEntry?.text ?? "";
    expect(text).toContain("Recent inbox thread:\n- Operator: Which is cheaper?\nThe operator replied ");
    expect(text.endsWith("Operator reply: And which is faster?")).toBe(true);
    expect(harness.warn).toHaveBeenCalledWith(expect.stringContaining("inbox reply thread not refreshed"));
  });
});
