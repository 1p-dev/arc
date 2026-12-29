import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * One helper for "tell the operator something, one-way", and who an answer or
 * a notification is from when a coding harness sends it
 * (private-repo/1p/plans/easy-mcp/PLAN.md, "Reuse map" and Tools).
 *
 * The same ask-then-close was written twice, in the `operator_notify` tool and
 * in the Communication page's test send; `notifyOperator` is it once, and all
 * three callers (those two and `operator.notify`) are pinned to go through it.
 * A harness is its key's contact and name, taken from the caller and never
 * from the params, on the notification it sends and on the answer it gives.
 *
 * The real registry over an in-memory orchestration database; the only thing
 * wrapped is `notifyOperator`, so the case can see who called it.
 */

vi.mock("./registry.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./registry.js")>();
  return { ...original, notifyOperator: vi.fn(original.notifyOperator) };
});

const { closeOrchestrationDb, getOrchestrationDb, setOrchestrationDbPathForTests } =
  await import("../../player-one-db/orchestration-store.js");
const { switchContactMode } = await import("../../notifications/index.js");
const registry = await import("./registry.js");
const { operatorHandlers } = await import("../../gateway/server-methods/operator.js");
const { createOperatorNotifyTool } = await import("../../agents/tools/operator/notify.js");

const notifySpy = vi.mocked(registry.notifyOperator);

const HARNESS_CLIENT = {
  connect: { role: "operator", scopes: ["operator.write"] },
  internal: {
    apiKeyCaller: {
      keyId: "ak_laptop",
      contactId: "contact_laptop",
      displayName: "Claude Code (laptop)",
      scopes: ["mcp.decide", "mcp.notify"],
      allowedMethods: new Set(["operator.respondToRequest", "operator.notify"]),
    },
  },
};

type Answer = { ok: boolean; payload: Record<string, unknown> };

async function call(method: string, params: Record<string, unknown>, client?: unknown): Promise<Answer> {
  const handler = (operatorHandlers as unknown as Record<string, (options: unknown) => Promise<void>>)[method];
  let answer: Answer | undefined;
  await handler?.({
    params,
    client: client ?? null,
    respond: (ok: boolean, payload: Record<string, unknown>) => {
      answer = { ok, payload };
    },
  });
  if (!answer) {
    throw new Error(`${method} did not answer`);
  }
  return answer;
}

function rows(): Array<Record<string, unknown>> {
  return getOrchestrationDb()
    .prepare(
      "SELECT question, source, urgency, reason, status, cancelReason, answeredVia, answeredFrom FROM operator_requests",
    )
    .all() as Array<Record<string, unknown>>;
}

beforeEach(() => {
  setOrchestrationDbPathForTests(":memory:");
  notifySpy.mockClear();
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
});

describe("notifyOperator", () => {
  it("asks for no reply and closes the row at once, keeping it for the record", async () => {
    const result = await registry.notifyOperator({
      message: "the nightly build failed",
      source: { kind: "agent", agentId: "ops" },
      urgency: "critical",
      reason: "Nightly release pipeline is blocked.",
    });

    expect(result.notifiedChannels).toContain("in-app");
    expect(rows()).toEqual([
      expect.objectContaining({
        question: "the nightly build failed",
        urgency: "urgent",
        reason: "Nightly release pipeline is blocked.",
        status: "cancelled",
        cancelReason: "notify_only",
      }),
    ]);
  });

  it("says on the text who a harness is, because a channel carries nothing else", async () => {
    await registry.notifyOperator({
      message: "the fix is pushed",
      source: { kind: "harness", contactId: "contact_laptop", displayName: "Claude Code (laptop)" },
    });

    const [row] = rows();
    expect(row?.question).toBe("Claude Code (laptop) (MCP): the fix is pushed");
    expect(JSON.parse(String(row?.source))).toEqual({
      kind: "harness",
      contactId: "contact_laptop",
      displayName: "Claude Code (laptop)",
    });
  });
});

describe("the three callers of notifyOperator", () => {
  it("are the agent tool, the Communication page's test send and operator.notify", async () => {
    await createOperatorNotifyTool("ops").execute("call-1", { message: "done", urgency: "fyi" });
    await call("operator.testChannel", { channel: "in-app" });
    await call("operator.notify", { message: "done", urgency: "normal" }, HARNESS_CLIENT);

    expect(notifySpy.mock.calls.map(([params]) => params.source)).toEqual([
      { kind: "agent", agentId: "ops" },
      { kind: "agent", agentId: "ui" },
      { kind: "harness", contactId: "contact_laptop", displayName: "Claude Code (laptop)" },
    ]);
    expect(notifySpy.mock.calls[0]?.[0]).toMatchObject({ urgency: "low" });
    expect(notifySpy.mock.calls[1]?.[0]).toMatchObject({
      channels: ["in-app"],
      cancelReason: "test_send",
      urgency: "low",
    });
    expect(notifySpy.mock.calls[1]?.[0]?.reason).toBeUndefined();
  });
});

describe("operator.notify", () => {
  it("takes who it is from from the caller, never from the params", async () => {
    const answer = await call(
      "operator.notify",
      {
        message: "please review PR 12",
        urgency: "critical",
        reason: "Release cut is waiting on PR 12.",
        source: { kind: "agent", agentId: "main" },
      },
      HARNESS_CLIENT,
    );

    expect(answer).toMatchObject({
      ok: true,
      payload: { notified: true, channels: expect.arrayContaining(["in-app"]) },
    });
    expect(notifySpy).toHaveBeenCalledWith({
      message: "please review PR 12",
      urgency: "urgent",
      reason: "Release cut is waiting on PR 12.",
      source: { kind: "harness", contactId: "contact_laptop", displayName: "Claude Code (laptop)" },
    });
  });

  it("refuses urgent notifications that omit a one-line reason", async () => {
    const missing = await call("operator.notify", { message: "wake up", urgency: "urgent" }, HARNESS_CLIENT);
    expect(missing).toMatchObject({
      ok: false,
      payload: { error: "urgent_reason_required" },
    });
    expect(String((missing.payload as { message?: string }).message)).toContain("reason");
  });

  it("refuses an empty message and routes an unknown urgency as normal", async () => {
    expect(await call("operator.notify", { message: "  " }, HARNESS_CLIENT)).toEqual({
      ok: false,
      payload: { error: "missing_param", message: "message is required" },
    });
    await call("operator.notify", { message: "hello", urgency: "whenever" }, HARNESS_CLIENT);
    expect(notifySpy.mock.calls.at(-1)?.[0]).toMatchObject({ urgency: "normal" });
  });

  it("refuses workspace:// links a harness API-key caller cannot access", async () => {
    const beforeCalls = notifySpy.mock.calls.length;
    const answer = await call(
      "operator.notify",
      { message: "See [secret](workspace://ws-private-123/plan.md)", urgency: "normal" },
      HARNESS_CLIENT,
    );
    expect(answer.ok).toBe(false);
    expect(answer.payload).toMatchObject({ error: "workspace_access_denied" });
    expect(notifySpy.mock.calls.length).toBe(beforeCalls);
  });
  it("reports Inbox recording and active mode when Sleep or Work sends no alert channels", async () => {
    switchContactMode({ modeId: "sleep" });

    const lowRaw = await createOperatorNotifyTool("general").execute("call-sleep-low", {
      message: "Morning check-up passed.",
      urgency: "low",
    });
    const low = JSON.parse(lowRaw.content[0].text) as Record<string, unknown>;
    expect(low).toEqual({
      notified: true,
      inInbox: true,
      channels: [],
      failedChannels: [],
      mode: "Sleep",
      note: "Recorded in the operator's Inbox. No channel was pinged because the operator's active mode (Sleep) does not send alerts for low notices. Do not resend.",
    });

    const normalRaw = await createOperatorNotifyTool("general").execute("call-sleep-normal", {
      message: "Daily check-up summary.",
      urgency: "normal",
    });
    const normal = JSON.parse(normalRaw.content[0].text) as Record<string, unknown>;
    expect(normal).toEqual({
      notified: true,
      inInbox: true,
      channels: [],
      failedChannels: [],
      mode: "Sleep",
      note: "Recorded in the operator's Inbox. No channel was pinged because the operator's active mode (Sleep) does not send alerts for normal notices. Do not resend.",
    });

    const rpc = await call("operator.notify", { message: "Check complete", urgency: "low" }, HARNESS_CLIENT);
    expect(rpc.ok).toBe(true);
    expect(rpc.payload).toMatchObject({
      notified: true,
      inInbox: true,
      channels: [],
      failedChannels: [],
      mode: "Sleep",
      note: expect.stringContaining("Recorded in the operator's Inbox."),
    });

    switchContactMode({ modeId: "work" });
    const workLowRaw = await createOperatorNotifyTool("general").execute("call-work-low", {
      message: "Quiet note during work.",
      urgency: "low",
    });
    const workLow = JSON.parse(workLowRaw.content[0].text) as Record<string, unknown>;
    expect(workLow).toMatchObject({
      notified: true,
      inInbox: true,
      channels: [],
      failedChannels: [],
      mode: "Work",
      note: expect.stringContaining("active mode (Work) does not send alerts for low notices"),
    });

    switchContactMode({ modeId: "home" });
    const homeNormalRaw = await createOperatorNotifyTool("general").execute("call-home-normal", {
      message: "Normal note with no phone registered.",
      urgency: "normal",
    });
    const homeNormal = JSON.parse(homeNormalRaw.content[0].text) as Record<string, unknown>;
    expect(homeNormal).toMatchObject({
      notified: true,
      inInbox: true,
      channels: [],
      failedChannels: [],
      mode: "Home",
      note: expect.stringContaining("No alert channel in the operator's active mode (Home) was available"),
    });

    const stored = getOrchestrationDb()
      .prepare("SELECT question, noticeUnread, status, cancelReason FROM operator_requests ORDER BY rowid")
      .all() as Array<Record<string, unknown>>;
    expect(stored).toHaveLength(5);
    for (const entry of stored) {
      expect(entry).toMatchObject({ noticeUnread: 1, status: "cancelled", cancelReason: "notify_only" });
    }
  });
});

describe("operator.respondToRequest from a harness", () => {
  it("records the harness as the answerer, whatever the params claim", async () => {
    const { requestId } = await registry.askOperator({
      question: "Ship the release?",
      source: { kind: "agent", agentId: "ops" },
    });

    const answer = await call(
      "operator.respondToRequest",
      { requestId, answer: "yes", via: "telegram", from: { senderId: "the-operator", displayName: "Operator" } },
      HARNESS_CLIENT,
    );

    expect(answer.ok).toBe(true);
    expect(registry.getOperatorRequest(requestId)).toMatchObject({
      status: "answered",
      answer: "yes",
      answeredVia: "mcp",
      answeredFrom: { senderId: "contact_laptop", displayName: "Claude Code (laptop)" },
    });
  });

  it("leaves every other caller's answer as it was", async () => {
    const { requestId } = await registry.askOperator({
      question: "Ship the release?",
      source: { kind: "agent", agentId: "ops" },
    });

    await call("operator.respondToRequest", { requestId, answer: "yes", via: "telegram", from: { senderId: "42" } });

    expect(registry.getOperatorRequest(requestId)).toMatchObject({
      answeredVia: "telegram",
      answeredFrom: { senderId: "42" },
    });
  });
});
