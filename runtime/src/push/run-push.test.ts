import { describe, expect, it, vi } from "vitest";
import type { LiveActivityRegistration } from "../infra/push-live-activities.js";
import type { PushRegistration } from "../infra/push-registrations.js";
import type { BuiltPushMessage } from "./notification.js";
import { createPushOutbox } from "./outbox.js";
import type { PushProviders, PushSendOutcome, PushSendTarget } from "./providers.js";
import {
  createRunPushService,
  RUN_PUSH_MIN_INTERVAL_MS,
  RUN_PUSH_START_AFTER_MS,
  type RunPushChatFacts,
} from "./run-push.js";

const CHAT = "agent:main:webchat:6f0c2d5e";
const T0 = 1_700_000_000_000;

function activity(deviceId: string, overrides: Partial<LiveActivityRegistration> = {}): LiveActivityRegistration {
  return {
    deviceId,
    userId: "sam",
    token: `${deviceId}-activity`, // secret-scan-ok: a made-up value for the test
    kind: "apns",
    appId: "playerone.sidekick",
    chatId: CHAT,
    preview: false,
    createdAtMs: T0,
    updatedAtMs: T0,
    ...overrides,
  };
}

function android(deviceId: string, overrides: Partial<PushRegistration> = {}): PushRegistration {
  return {
    deviceId,
    userId: "sam",
    token: `${deviceId}-fcm`, // secret-scan-ok: a made-up value for the test
    kind: "fcm",
    appId: "playerone.sidekick",
    preview: false,
    createdAtMs: T0,
    updatedAtMs: T0,
    ...overrides,
  };
}

type Sent = { target: PushSendTarget; message: BuiltPushMessage };
let worldCount = 0;

/** The service over fakes: a clock and timers moved by hand, providers that record. */
function world() {
  const state = {
    nowMs: T0,
    activities: [] as LiveActivityRegistration[],
    registrations: [] as PushRegistration[],
    chat: { chatKind: "chat", agentName: "Ready", onChannel: false, title: "Trip to Lisbon" } as RunPushChatFacts,
    connected: new Set<string>(),
    allowPreviews: false,
    answer: (async () => ({ ok: true, transport: "direct" })) as (sent: Sent) => Promise<PushSendOutcome>,
  };
  const sent: Sent[] = [];
  const timers = new Map<number, { at: number; fn: () => void }>();
  let nextTimer = 1;
  const providers: PushProviders = {
    resolve: async () => ({
      ok: true,
      value: {
        transport: "direct",
        send: async (target, message) => {
          sent.push({ target, message });
          return await state.answer({ target, message });
        },
      },
    }),
  };
  worldCount += 1;
  const warn = vi.fn();
  const outbox = createPushOutbox({ log: { warn }, gateKey: `run-push-test-${worldCount}`, timeoutMs: 15_000 });
  const service = createRunPushService({
    listLiveActivities: async () => state.activities,
    removeLiveActivities: async (match) => {
      const before = state.activities.length;
      state.activities = state.activities.filter((row) => !match(row));
      return before - state.activities.length;
    },
    listRegistrations: async () => state.registrations,
    pruneToken: async ({ token }) => {
      state.registrations = state.registrations.filter((row) => row.token !== token);
      return true;
    },
    providers,
    outbox,
    chatFacts: () => state.chat,
    connectedDevices: () => state.connected,
    instanceOrigin: () => "https://arc.example.com",
    allowPreviews: () => state.allowPreviews,
    now: () => state.nowMs,
    setTimer: (fn, ms) => {
      const id = nextTimer++;
      timers.set(id, { at: state.nowMs + ms, fn });
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id as number);
    },
    log: { warn },
  });
  /** Move the clock, firing every timer that falls due, then let the sends finish. */
  const advance = async (ms: number) => {
    const until = state.nowMs + ms;
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, timer]) => timer.at <= until)
        .toSorted((a, b) => a[1].at - b[1].at)[0];
      if (!due) {
        break;
      }
      timers.delete(due[0]);
      state.nowMs = due[1].at;
      due[1].fn();
    }
    state.nowMs = until;
    await outbox.settled();
  };
  const settle = async () => await outbox.settled();
  const aps = (entry: Sent) =>
    entry.message.family === "apns" ? (entry.message.payload.aps as Record<string, unknown>) : {};
  const data = (entry: Sent) =>
    entry.message.family === "fcm"
      ? (entry.message.message.data as Record<string, string>)
      : ({} as Record<string, string>);
  const start = () => service.progress({ type: "start", chatId: CHAT, runId: "run-1", startedAtMs: state.nowMs });
  const tool = (toolName: string) => service.progress({ type: "tool", chatId: CHAT, runId: "run-1", toolName });
  const text = (value: string) => service.progress({ type: "text", chatId: CHAT, runId: "run-1", text: value });
  const end = (outcome: "done" | "stopped" | "failed" = "done") =>
    service.progress({ type: "end", chatId: CHAT, runId: "run-1", outcome });
  return { state, sent, service, advance, settle, aps, data, start, tool, text, end, warn };
}

describe("when a run's status is pushed", () => {
  it("a short run sends no step, only the end the app's activity waits for", async () => {
    const w = world();
    w.state.activities = [activity("sams-iphone")];
    w.start();
    w.tool("web_search");
    await w.advance(RUN_PUSH_START_AFTER_MS - 1_000);
    expect(w.sent).toEqual([]);
    w.end();
    await w.settle();
    expect(w.sent).toHaveLength(1);
    expect(w.aps(w.sent[0])).toMatchObject({ event: "end", "content-state": { phase: "done", label: "Done" } });
  });

  it("a long run: one step after the start window, then at most one per interval, the newest winning", async () => {
    const w = world();
    w.state.activities = [activity("sams-iphone")];
    w.start();
    w.tool("read");
    await w.advance(RUN_PUSH_START_AFTER_MS);
    expect(w.sent.map((entry) => w.aps(entry)["content-state"])).toEqual([
      expect.objectContaining({ label: "Reading file", phase: "working" }),
    ]);
    w.tool("exec");
    w.tool("web_search");
    w.tool("web_fetch");
    await w.advance(RUN_PUSH_MIN_INTERVAL_MS - 1);
    expect(w.sent).toHaveLength(1);
    await w.advance(1);
    expect(w.sent).toHaveLength(2);
    expect(w.aps(w.sent[1])).toMatchObject({ event: "update", "content-state": { label: "Fetching page" } });
    // A step that changes nothing shown is not sent.
    w.tool("web_fetch");
    await w.advance(RUN_PUSH_MIN_INTERVAL_MS * 2);
    expect(w.sent).toHaveLength(2);
  });

  it("the end goes at once whatever the interval, and the chat's activity tokens go with it", async () => {
    const w = world();
    w.state.activities = [activity("sams-iphone"), activity("sams-iphone", { chatId: "agent:main:other", token: "x" })];
    w.start();
    await w.advance(RUN_PUSH_START_AFTER_MS);
    w.tool("exec");
    w.end("stopped");
    await w.settle();
    const last = w.sent.at(-1)!;
    expect(w.aps(last)).toMatchObject({ event: "end", "content-state": { phase: "stopped" } });
    expect(w.aps(last)["dismissal-date"]).toEqual(expect.any(Number));
    expect(w.state.activities.map((row) => row.chatId)).toEqual(["agent:main:other"]);
    // A step queued before the end is never sent after it.
    await w.advance(RUN_PUSH_MIN_INTERVAL_MS * 3);
    expect(w.aps(w.sent.at(-1)!).event).toBe("end");
  });

  it("starts an activity on an iPhone with a push-to-start token, once a run, and never on one already connected", async () => {
    const w = world();
    w.state.activities = [
      activity("sams-iphone", { chatId: undefined, token: "sam-start", accountId: "acct-sam" }),
      activity("alexs-iphone", { chatId: undefined, token: "alex-start" }),
    ];
    w.state.connected = new Set(["alexs-iphone"]);
    w.start();
    await w.advance(RUN_PUSH_START_AFTER_MS);
    w.tool("exec");
    await w.advance(RUN_PUSH_MIN_INTERVAL_MS);
    const starts = w.sent.filter((entry) => w.aps(entry).event === "start");
    expect(starts.map((entry) => entry.target.token)).toEqual(["sam-start"]);
    expect(w.aps(starts[0]).attributes).toEqual({
      accountId: "acct-sam",
      chatId: CHAT,
      agentName: "Ready",
      title: "",
    });
  });

  it("a connected iPhone's own activity is left to the app until the end", async () => {
    const w = world();
    w.state.activities = [activity("sams-iphone")];
    w.state.connected = new Set(["sams-iphone"]);
    w.start();
    await w.advance(RUN_PUSH_START_AFTER_MS);
    expect(w.sent).toEqual([]);
    w.end();
    await w.settle();
    expect(w.sent.map((entry) => w.aps(entry).event)).toEqual(["end"]);
  });

  it("an Android phone hears a high-priority start, normal steps and a high-priority end; a connected one hears nothing", async () => {
    const w = world();
    w.state.registrations = [android("sams-pixel"), android("alexs-pixel"), { ...android("iphone"), kind: "apns" }];
    w.state.connected = new Set(["alexs-pixel"]);
    w.start();
    await w.advance(RUN_PUSH_START_AFTER_MS);
    w.tool("exec");
    await w.advance(RUN_PUSH_MIN_INTERVAL_MS);
    w.end("failed");
    await w.settle();
    expect(w.sent.every((entry) => entry.target.deviceId === "sams-pixel")).toBe(true);
    expect(
      w.sent.map((entry) => [
        w.data(entry).event,
        w.data(entry).phase,
        entry.message.family === "fcm" ? (entry.message.message.android as Record<string, unknown>).priority : "",
      ]),
    ).toEqual([
      ["start", "working", "HIGH"],
      ["update", "working", "NORMAL"],
      ["end", "failed", "HIGH"],
    ]);
  });

  it("a phone that connects mid-run is still told the end", async () => {
    const w = world();
    w.state.registrations = [android("sams-pixel")];
    w.start();
    await w.advance(RUN_PUSH_START_AFTER_MS);
    w.state.connected = new Set(["sams-pixel"]);
    w.end();
    await w.settle();
    expect(w.sent.map((entry) => w.data(entry).event)).toEqual(["start", "end"]);
  });

  it("a helper's or a channel's run moves an activity the app made, but starts none and tells no Android phone", async () => {
    for (const chat of [
      { chatKind: "helper", agentName: "Ready", onChannel: false },
      { chatKind: "chat", agentName: "Ready", onChannel: true },
    ] as RunPushChatFacts[]) {
      const w = world();
      w.state.chat = chat;
      w.state.activities = [activity("sams-iphone"), activity("alexs-iphone", { chatId: undefined, token: "start" })];
      w.state.registrations = [android("sams-pixel")];
      w.start();
      await w.advance(RUN_PUSH_START_AFTER_MS);
      w.end();
      await w.settle();
      expect(w.sent.map((entry) => [entry.target.deviceId, w.aps(entry).event])).toEqual([
        ["sams-iphone", "update"],
        ["sams-iphone", "end"],
      ]);
    }
  });

  it("carries the agent's words only where the token and the instance both allow a preview", async () => {
    const w = world();
    w.state.activities = [activity("sams-iphone"), activity("alexs-iphone", { token: "alex", preview: true })];
    w.start();
    w.text("[*] Comparing three hotels\nThe first");
    await w.advance(RUN_PUSH_START_AFTER_MS);
    const label = (deviceId: string) =>
      (w.aps(w.sent.find((entry) => entry.target.deviceId === deviceId)!)["content-state"] as Record<string, unknown>)
        .label;
    expect(label("sams-iphone")).toBe("Writing");
    expect(label("alexs-iphone")).toBe("Writing");
    w.sent.length = 0;
    w.state.allowPreviews = true;
    w.text("[*] Comparing three hotels\n[*] Booking the second\nThe");
    await w.advance(RUN_PUSH_MIN_INTERVAL_MS);
    expect(label("sams-iphone")).toBe("Writing");
    expect(label("alexs-iphone")).toBe("Booking the second");
  });

  it("a token Apple calls gone is dropped; one Google calls gone is pruned", async () => {
    const w = world();
    w.state.activities = [activity("sams-iphone")];
    w.state.registrations = [android("sams-pixel")];
    w.state.answer = async () => ({ ok: false, transport: "direct", status: 410, reason: "Unregistered", gone: true });
    w.start();
    await w.advance(RUN_PUSH_START_AFTER_MS);
    expect(w.state.activities).toEqual([]);
    expect(w.state.registrations).toEqual([]);
    expect(w.warn).toHaveBeenCalledWith(
      "run status push refused by the provider",
      expect.objectContaining({ gone: true }),
    );
  });

  it("a continuation run carries the turn on: the same clock, and no second start", async () => {
    const w = world();
    w.state.registrations = [android("sams-pixel")];
    w.start();
    await w.advance(RUN_PUSH_START_AFTER_MS);
    w.service.progress({ type: "start", chatId: CHAT, runId: "run-2", startedAtMs: w.state.nowMs });
    w.service.progress({ type: "tool", chatId: CHAT, runId: "run-2", toolName: "exec" });
    await w.advance(RUN_PUSH_MIN_INTERVAL_MS);
    expect(w.sent.map((entry) => [w.data(entry).event, w.data(entry).startedAt])).toEqual([
      ["start", String(T0)],
      ["update", String(T0)],
    ]);
  });

  it("never throws into the agent-event path", () => {
    const w = world();
    const broken = createRunPushService({
      ...({} as Parameters<typeof createRunPushService>[0]),
      now: () => {
        throw new Error("clock broke");
      },
      log: { warn: w.warn },
    });
    expect(() => broken.progress({ type: "start", chatId: CHAT, runId: "r" })).not.toThrow();
    expect(w.warn).toHaveBeenCalledWith("run status push failed", expect.objectContaining({ evt: "push-run-failed" }));
  });
});
