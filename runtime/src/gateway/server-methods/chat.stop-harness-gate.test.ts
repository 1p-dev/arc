/**
 * The gateway's own stop doors on a coding harness's turn (T-9d01c3c8537d, review of #219): `chat.abort`, and
 * `chat.send` with a stop word, need only operator.write, and an unowned run (a harness a manager or teammate started)
 * let any write client stop it. On a harness's session both now ask the admin half of #207's gate
 * (`commands-acp/gate.ts`, `acpSessionStopAdminRefusal`); every other session keeps its old rule.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createActiveRun, createChatAbortContext, invokeChatAbortHandler } from "./chat.abort.test-helpers.js";

const hoisted = vi.hoisted(() => ({
  harnessRow: false,
  cancelRemoteHalf: vi.fn(async () => ({ requested: 0, settled: 0, unreachable: 0, notYours: 0 })),
}));

vi.mock("../../a2a/conversation/cancel.js", () => ({ cancelA2aDirectChatTurns: hoisted.cancelRemoteHalf }));

// The session's row as the harness predicate reads it (`agents/harness-permissions/drive.ts`, `isHarnessSession`):
// ACP metadata when the test says the chat is a harness's, none otherwise.
vi.mock("../../acp/runtime/session-meta.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../acp/runtime/session-meta.js")>();
  return {
    ...actual,
    readAcpSessionEntry: () =>
      hoisted.harnessRow
        ? { acp: { agent: "claude", backend: "acpx", mode: "persistent", state: "running" } }
        : undefined,
  };
});

vi.mock("../session-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../session-utils.js")>();
  return {
    ...original,
    loadSessionEntry: (sessionKey: string) => ({
      cfg: {},
      storePath: "missing-sessions.json",
      entry: { sessionId: `session-for-${sessionKey}` },
      canonicalKey: sessionKey,
    }),
  };
});

const { chatHandlers } = await import("./chat.js");

// The one chat key the neighbouring abort suites use; whether it is a harness's is the row's (`hoisted.harnessRow`).
const CHAT = "main";
const REFUSAL_OPENING = "To stop a coding harness's turn, open its chat on the dashboard";

function client(scopes: string[]) {
  return { connId: "conn-1", connect: { device: { id: "device-1" }, scopes } };
}
const WRITE_ONLY = client(["operator.write"]);
const APP_CREDENTIAL = client(["operator.read", "operator.write"]);
const OPERATOR = client(["operator.admin"]);

/** A turn running in the chat that nobody's connection owns, as a harness a manager or teammate started. */
function runningTurn() {
  const run = createActiveRun(CHAT);
  return { run, context: createChatAbortContext({ chatAbortControllers: new Map([["run-1", run]]) }) };
}

async function chatAbort(context: ReturnType<typeof createChatAbortContext>, who: ReturnType<typeof client>) {
  return await invokeChatAbortHandler({
    handler: chatHandlers["chat.abort"],
    context,
    request: { sessionKey: CHAT },
    client: who,
  });
}

async function typedStop(context: ReturnType<typeof createChatAbortContext>, who: ReturnType<typeof client>) {
  const respond = vi.fn();
  await chatHandlers["chat.send"]({
    params: { sessionKey: CHAT, message: "/stop", idempotencyKey: `idem-stop-${Math.random()}` },
    respond,
    context: context as never,
    req: {} as never,
    client: who as never,
    isWebchatConnect: () => false,
  });
  return respond;
}

afterEach(() => {
  hoisted.harnessRow = false;
  hoisted.cancelRemoteHalf.mockClear();
});

describe.each([
  ["chat.abort", chatAbort],
  ["chat.send /stop", typedStop],
] as const)("%s", (_door, stop) => {
  it.each([
    ["a write-only connection", WRITE_ONLY],
    ["an app credential's connection", APP_CREDENTIAL],
  ] as const)("refuses %s on a harness's turn, and nothing is stopped", async (_label, who) => {
    hoisted.harnessRow = true;
    const { run, context } = runningTurn();

    const respond = await stop(context, who);

    const [ok, payload, error] = respond.mock.calls.at(-1) ?? [];
    expect(ok).toBe(false);
    expect(payload).toBeUndefined();
    expect(error?.message).toMatch(new RegExp(`^${REFUSAL_OPENING}`));
    expect(error?.message).toContain("operator.admin");
    expect(run.controller.signal.aborted).toBe(false);
    expect(context.chatAbortControllers.has("run-1")).toBe(true);
    expect(hoisted.cancelRemoteHalf).not.toHaveBeenCalled();
  });

  it("refuses the write-only device that started the harness's turn, too", async () => {
    hoisted.harnessRow = true;
    const run = createActiveRun(CHAT, { owner: { connId: "conn-1", deviceId: "device-1" } });
    const context = createChatAbortContext({ chatAbortControllers: new Map([["run-1", run]]) });

    const respond = await stop(context, WRITE_ONLY);

    expect(respond.mock.calls.at(-1)?.[0]).toBe(false);
    expect(run.controller.signal.aborted).toBe(false);
  });

  it("stops a harness's turn for the operator's dashboard, with operator.admin", async () => {
    hoisted.harnessRow = true;
    const { run, context } = runningTurn();

    const respond = await stop(context, OPERATOR);

    const [ok, payload] = respond.mock.calls.at(-1) ?? [];
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ aborted: true, runIds: ["run-1"] });
    expect(run.controller.signal.aborted).toBe(true);
  });

  it("stops an ordinary agent's turn for a write-only connection, as before", async () => {
    const { run, context } = runningTurn();

    const respond = await stop(context, WRITE_ONLY);

    const [ok, payload] = respond.mock.calls.at(-1) ?? [];
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ aborted: true, runIds: ["run-1"] });
    expect(run.controller.signal.aborted).toBe(true);
  });
});
