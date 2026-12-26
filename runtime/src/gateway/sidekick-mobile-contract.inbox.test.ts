/**
 * What the Sidekick phone apps read from the operator's Inbox, held against
 * the answers themselves.
 *
 * `sidekick-mobile-contract.test.ts` checks a call's fields through its answer
 * schema, and the Inbox calls have none. So a few entries are filed here, read
 * the way the iPhone reads them, and every field the phones' list names has to
 * be in what comes back: a needed one in every answer, one the phones cope
 * without (`?`) in at least one.
 *
 * The chat an entry comes from is stood in for. Its transcript is read by the
 * runtime's own reader, so a message has the shape a phone gets.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  observeOperatorReplyAssistantOutput,
  resetOperatorConversationStateForTests,
} from "../channels/operator/conversation-state.js";
import { extractPointedTurnMessages } from "../channels/operator/inbox-thread.js";
import {
  askOperator,
  cancelOperatorRequest,
  closeOperatorRequest,
  dismissOperatorRequest,
  notifyOperator,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
  updateOperatorQuestionText,
} from "../channels/operator/registry.js";
import { installOperatorChatBridge } from "../channels/operator/request-entries.js";
import {
  clearNotificationChannelsForTests,
  createWebUiNotificationChannel,
  registerNotificationChannel,
} from "../notifications/index.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { createProject, setSessionProjectId } from "../projects/store.js";
import { GATEWAY_CLIENT_IDS } from "./protocol/client-info.js";
import { operatorHandlers } from "./server-methods/operator.js";
import contract from "./sidekick-mobile-contract.json" with { type: "json" };

const CHAT = "agent:alpha:aa:phone-inbox";
const CARD = `ui_${"a".repeat(20)}`;
const RUN = "run-1";
const source = { kind: "agent", agentId: "alpha", sessionKey: CHAT } as const;

vi.mock("../ui-cards/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ui-cards/index.js")>()),
  getUiCardById: (uiId: string) => ({
    uiId,
    sessionKey: CHAT,
    title: "A card",
    spec: { root: "root", components: [{ id: "root", component: "Column", children: [] }] },
    data: {},
    finalActions: [],
    wait: false,
    revision: 1,
    state: "open",
  }),
}));

type Answer = Record<string, unknown>;
let dir: string;
let uninstallBridge: () => void;

/** Asks as a signed-in iPhone does. */
async function ask(method: string, params: Record<string, unknown>): Promise<Answer> {
  let answer: Answer | undefined;
  await operatorHandlers[method]({
    params,
    client: {
      connect: {
        role: "operator",
        scopes: ["operator.admin", "operator.write"],
        device: { id: "phone-1" },
        client: { id: GATEWAY_CLIENT_IDS.IOS_APP, mode: "ui", version: "1.0.0", platform: "ios" },
      },
    },
    respond: (ok: boolean, payload: unknown) => {
      expect(ok, `${method}: ${JSON.stringify(payload)}`).toBe(true);
      answer = payload as Answer;
    },
  } as never);
  return answer!;
}

/** Every value a dotted path of the phones' list finds (`[]` steps into items); `undefined` where it is missing. */
function valuesAt(value: unknown, path: string[]): unknown[] {
  const [first, ...rest] = path;
  if (first === undefined) {
    return [value];
  }
  const found = (value as Answer | null | undefined)?.[first.replace(/\[\]$/, "")];
  const values = first.endsWith("[]") && Array.isArray(found) ? found : [found];
  return values.flatMap((entry) => valuesAt(entry, rest));
}

/** The fields the phones read from `method` that these answers do not give them. */
function missingFrom(method: string, answers: Answer[]): string[] {
  const reads = contract.methods.find((entry) => entry.method === method)?.reads ?? [];
  expect(reads.length, `${method} has fields to check`).toBeGreaterThan(0);
  return reads.filter((read) => {
    const values = answers.flatMap((answer) => valuesAt(answer, read.replace(/\?$/, "").split(".")));
    const has = (value: unknown) => value !== undefined && value !== null;
    return read.endsWith("?") ? !values.some(has) : !values.every(has) || values.length === 0;
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "player-one-phone-inbox-"));
  setOrchestrationDbPathForTests(join(dir, "orchestration.db"));
  setPlayerOneDbPathForTests(join(dir, "player-one.db"));
  resetOperatorConversationStateForTests();
  clearNotificationChannelsForTests();
  registerNotificationChannel(
    createWebUiNotificationChannel({ emitAlert: () => undefined, hasConnectedBrowser: () => false }),
  );
  const inApp = ["in-app"];
  setOperatorConfigReader(() => ({
    channels: {},
    routing: { default: inApp, normal: inApp, urgent: inApp, low: inApp },
  }));
  setOperatorOutboundSender(async () => ({ ok: true }));
  uninstallBridge = installOperatorChatBridge({
    appendPassive: async () => {},
    deliverTurn: async () => {},
    deliverReplyTurn: async () => ({ delivered: true, runId: RUN, sessionId: "s1", userMessageId: "m1" }),
    resolveReplySession: async () => ({
      ok: true,
      sessionKey: CHAT,
      sessionId: "s1",
      changed: false,
      createdFresh: false,
    }),
    inspectReplyTarget: ({ agentId }) => ({ agentId, agentName: "Alpha", live: true }),
    readThreadTurn: async (pointer) =>
      extractPointedTurnMessages({
        pointer,
        transcriptMessages: [
          { role: "user", clientMessageId: pointer.userMessageId, content: "Why now?", timestamp: Date.now() },
          { role: "assistant", content: [{ type: "text", text: "It ships today." }], timestamp: Date.now() },
        ],
      }),
    chatTitle: () => "A chat",
    canReplyToSession: () => true,
  });
});

afterEach(() => {
  uninstallBridge();
  stopOperatorDeadlineTimer();
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  clearNotificationChannelsForTests();
  resetOperatorConversationStateForTests();
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

it("answers the phones' Inbox calls with every field their list names", async () => {
  setSessionProjectId(CHAT, createProject({ name: "Studio" }).id);
  const file = async (question: string, more: Partial<Parameters<typeof askOperator>[0]> = {}) =>
    (await askOperator({ question, source, channels: [], ...more })).requestId;

  // One entry with all an agent can file, revised, replied to by the person and answered by the agent.
  const full = await file("Ship it?", {
    tagline: "The build is green",
    context: "All checks passed.",
    body: { markdown: "**Ready** to ship.", uiIds: [CARD] },
    priority: "high",
    timeoutMs: 60 * 60_000,
    options: [{ label: "Ship it", effect: "Publishes the build" }, "Wait"],
    recommendation: "Ship it",
    tags: ["release"],
  });
  expect(updateOperatorQuestionText({ requestId: full, question: "Ship it today?" }).ok).toBe(true);
  const reply = await ask("operator.replyToRequest", { requestId: full, message: "Why now?", via: "in-app" });
  expect(observeOperatorReplyAssistantOutput({ sessionKey: CHAT, runId: RUN, text: "It ships today." })).toBe(1);

  // One that nobody has opened, a notice, and one for each way an entry ends.
  const unread = await file("Lunch?");
  await notifyOperator({ message: "The backup finished.", source, channels: [] });
  await ask("operator.respondToRequest", { requestId: await file("Go?"), answer: "Yes", revision: 1, via: "in-app" });
  await dismissOperatorRequest({ requestId: await file("Later?"), via: "in-app", undoWindowMs: 0 });
  await closeOperatorRequest({ requestId: await file("Which one?"), outcome: "Took the first one." });
  await cancelOperatorRequest({ requestId: await file("Still needed?"), reason: "No longer needed" });

  const list = (view: string, limit: number) =>
    ask("operator.inboxListAll", { view, includeCounts: true, limit, recipient: "mine" });
  const lists = [await list("waiting", 24), await list("history", 24), await list("history", 1)];
  const threads = [
    await ask("operator.inboxThreadAll", { id: full }),
    await ask("operator.inboxThreadAll", { id: unread }),
  ];

  expect({
    list: missingFrom("operator.inboxListAll", lists),
    thread: missingFrom("operator.inboxThreadAll", threads),
    reply: missingFrom("operator.replyToRequest", [reply]),
  }).toEqual({ list: [], thread: [], reply: [] });
});
