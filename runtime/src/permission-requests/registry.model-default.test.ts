/**
 * A `model-default` request through the lifecycle: it is the instance's, so
 * the asking agent stands in as its target, and it is refused for another
 * agent; its card carries the change for the card to draw; approving hands it
 * to the host's apply, and saying no changes nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  configurePermissionRequests,
  raisePermissionRequest,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
  type PermissionRequestAgent,
  type PermissionRequestHost,
  type PermissionRequestRecord,
} from "./registry.js";

const AGENTS: Record<string, PermissionRequestAgent> = {
  main: { id: "main", name: "Nova", sandboxed: false },
  helper: { id: "helper", name: "Helper", sandboxed: false },
  website: { id: "website", name: "Website", sandboxed: true, ownerId: "main" },
};

const change = {
  kind: "model-default",
  setting: "speech",
  provider: "player-one-fixture-voice",
  model: "fixture-speech-fast",
  label: "Fixture Voice Speech Fast",
};

function makeHost() {
  return {
    describeAgent: vi.fn(async (id: string): Promise<PermissionRequestAgent | null> => AGENTS[id] ?? null),
    checkChange: vi.fn(async (): Promise<string | null> => null),
    apply: vi.fn(async (_record: PermissionRequestRecord): Promise<void> => {}),
    appendPassive: vi.fn(
      async (_params: Parameters<PermissionRequestHost["appendPassive"]>[0]): Promise<unknown> => undefined,
    ),
    deliverTurn: vi.fn(
      async (_params: Parameters<PermissionRequestHost["deliverTurn"]>[0]): Promise<unknown> => undefined,
    ),
  } satisfies PermissionRequestHost;
}

describe("a model-default request", () => {
  let host: ReturnType<typeof makeHost>;

  beforeEach(() => {
    vi.useFakeTimers();
    resetPermissionRequestsForTests();
    host = makeHost();
    configurePermissionRequests(host);
  });

  afterEach(() => {
    resetPermissionRequestsForTests();
    vi.useRealTimers();
  });

  it("stands the asking agent in as its target, and puts the change on the card", async () => {
    const raised = await raisePermissionRequest({
      requesterId: "helper",
      change,
      reason: "The operator asked for quicker spoken replies",
      sessionKey: "agent:helper:main",
    });
    expect(raised.ok).toBe(true);
    const record = raised.ok ? raised.record : undefined;
    expect(record).toMatchObject({
      requesterId: "helper",
      targetId: "helper",
      question: "Helper asks to make Fixture Voice Speech Fast the default speech model",
      asked: "make Fixture Voice Speech Fast the default speech model",
    });
    expect(host.checkChange).toHaveBeenCalledWith(AGENTS.helper, change, { sessionKey: "agent:helper:main" });
    const card = host.appendPassive.mock.calls[0]?.[0];
    expect(card?.data).toMatchObject({ event: "requested", change, cardOnly: true });
  });

  it("names no other agent", async () => {
    const raised = await raisePermissionRequest({ requesterId: "main", targetId: "helper", change, reason: "x" });
    expect(raised).toEqual({ ok: false, reason: expect.stringContaining("names no agent") });
  });

  it("is not a sandboxed agent's to ask", async () => {
    const raised = await raisePermissionRequest({ requesterId: "website", change, reason: "x" });
    expect(raised.ok).toBe(false);
    expect(host.apply).not.toHaveBeenCalled();
  });

  it("is refused with the host's reason when the model cannot be set, and nothing is raised", async () => {
    host.checkChange.mockResolvedValueOnce("the provider is switched off");
    const raised = await raisePermissionRequest({ requesterId: "helper", change, reason: "x" });
    expect(raised).toEqual({ ok: false, reason: "the provider is switched off" });
    expect(host.appendPassive).not.toHaveBeenCalled();
  });

  it("is applied on approval with the answer the agent reads, and not at all on no", async () => {
    const first = await raisePermissionRequest({
      requesterId: "helper",
      change,
      reason: "x",
      sessionKey: "agent:helper:main",
    });
    const approvedId = first.ok ? first.record.id : "";
    const approved = await resolvePermissionRequest({ id: approvedId, decision: "approve", resolvedBy: "operator" });
    expect(approved.ok).toBe(true);
    expect(host.apply).toHaveBeenCalledTimes(1);
    expect(host.deliverTurn.mock.calls[0]?.[0].input.text).toBe(
      "The operator approved your request: Fixture Voice Speech Fast is now the default speech model. Continue the task.",
    );

    const second = await raisePermissionRequest({
      requesterId: "helper",
      change: { ...change, setting: "narration" },
      reason: "x",
      sessionKey: "agent:helper:main",
    });
    await resolvePermissionRequest({ id: second.ok ? second.record.id : "", decision: "deny", resolvedBy: "operator" });
    expect(host.apply).toHaveBeenCalledTimes(1);
  });

  it("deduplicates an identical ask while it waits", async () => {
    const first = await raisePermissionRequest({ requesterId: "helper", change, reason: "x" });
    const again = await raisePermissionRequest({ requesterId: "helper", change, reason: "x" });
    expect(again).toMatchObject({ ok: true, deduplicated: true });
    expect(again.ok && first.ok ? again.record.id : "a").toBe(first.ok ? first.record.id : "b");
  });
});
