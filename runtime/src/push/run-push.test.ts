import { describe, expect, it, vi } from "vitest";
import type { LiveActivityRegistration } from "../infra/push-live-activities.js";
import type { PushRegistration, RunPushTargets } from "../infra/push-registrations.js";
import type { ChatViewer } from "../notifications/reply-alerts.js";
import { type BuiltPushMessage, pushChatRef } from "./notification.js";
import { createPushOutbox } from "./outbox.js";
import type { PushProviders, PushSendOutcome, PushSendTarget, PushTransport } from "./providers.js";
import {
  createRunPushService,
  RELAY_MAX_APNS_TOKEN_CHARS,
  RUN_PUSH_MAX_STEPS_PER_RUN,
  RUN_PUSH_MIN_INTERVAL_MS,
  RUN_PUSH_RATE_LIMITED_PAUSE_MS,
  RUN_PUSH_SENDS_PER_MINUTE,
  RUN_PUSH_START_AFTER_MS,
  type RunPushChatFacts,
} from "./run-push.js";

const CHAT = "agent:main:webchat:6f0c2d5e";
const T0 = 1_700_000_000_000;
/** Made-up 32-byte keys, base64url, as `push.register` answers them. */
const REF_KEY = Buffer.alloc(32, 1).toString("base64url");
const PERSONS_CHAT: RunPushChatFacts = {
  chatKind: "chat",
  agentName: "Ready",
  onChannel: false,
  startedElsewhere: false,
  voiceCallLive: false,
  harness: false,
  title: "Trip to Lisbon",
};

function activity(deviceId: string, overrides: Partial<LiveActivityRegistration> = {}): LiveActivityRegistration {
  return {
    deviceId,
    userId: "sam",
    token: `${deviceId}-activity`, // secret-scan-ok: a made-up value for the test
    kind: "apns",
    appId: "playerone.sidekick",
    chatId: CHAT,
    preview: false,
    refKey: REF_KEY,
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
    refKey: REF_KEY,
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
    chat: { ...PERSONS_CHAT } as RunPushChatFacts,
    connected: new Set<string>(),
    viewers: [] as ChatViewer[],
    allowPreviews: false,
    phoneTakesAlerts: true,
    apnsConfigured: true,
    fcmConfigured: true,
    transport: "direct" as PushTransport,
    answer: (async () => ({ ok: true, transport: "direct" })) as (sent: Sent) => Promise<PushSendOutcome>,
  };
  const calls = { chatFacts: 0, listLiveActivities: 0, listRegistrations: 0, timers: 0 };
  /** The registration file's cached summary, as `peekRunPushTargets` keeps it. */
  const targets = (): RunPushTargets => ({
    fcm: state.registrations.filter((row) => row.kind === "fcm").length,
    liveActivities: state.activities.length,
    pushToStart: state.activities.filter((row) => row.chatId === undefined).length,
    chats: new Set(state.activities.flatMap((row) => (row.chatId ? [row.chatId] : []))),
  });
  const sent: Sent[] = [];
  const timers = new Map<number, { at: number; fn: () => void }>();
  let nextTimer = 1;
  const providers: PushProviders = {
    resolve: async (family) => {
      const configured = family === "apns" ? state.apnsConfigured : state.fcmConfigured;
      if (!configured) {
        return { ok: false, error: `${family} is not configured` };
      }
      return {
        ok: true,
        value: {
          transport: state.transport,
          send: async (target, message) => {
            sent.push({ target, message });
            return await state.answer({ target, message });
          },
        },
      };
    },
  };
  worldCount += 1;
  const warn = vi.fn();
  const outbox = createPushOutbox({ log: { warn }, gateKey: `run-push-test-${worldCount}`, timeoutMs: 15_000 });
  const service = createRunPushService({
    targets,
    listLiveActivities: async () => {
      calls.listLiveActivities += 1;
      return state.activities;
    },
    removeLiveActivities: async (match) => {
      const before = state.activities.length;
      state.activities = state.activities.filter((row) => !match(row));
      return before - state.activities.length;
    },
    listRegistrations: async () => {
      calls.listRegistrations += 1;
      return state.registrations;
    },
    pruneToken: async ({ token }) => {
      state.registrations = state.registrations.filter((row) => row.token !== token);
      return true;
    },
    providers,
    outbox,
    chatFacts: () => {
      calls.chatFacts += 1;
      return state.chat;
    },
    chatViewers: () => state.viewers,
    connectedDevices: () => state.connected,
    instanceOrigin: () => "https://arc.example.com",
    allowPreviews: () => state.allowPreviews,
    phoneTakesAlerts: () => state.phoneTakesAlerts,
    now: () => state.nowMs,
    setTimer: (fn, ms) => {
      calls.timers += 1;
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
  return { state, sent, service, advance, settle, aps, data, start, tool, text, end, warn, calls };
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
      chatRef: pushChatRef(REF_KEY, CHAT),
      agentName: "Ready",
      title: "",
    });
    expect(JSON.stringify(w.sent.map((entry) => entry.message))).not.toContain(CHAT);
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

  it("a mode that keeps the phone quiet (Sleep) starts nothing, while an activity the app made still moves", async () => {
    const w = world();
    w.state.phoneTakesAlerts = false;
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
  });

  it("an Android phone told before the mode went quiet hears the run to its end", async () => {
    const w = world();
    w.state.registrations = [android("sams-pixel")];
    w.start();
    await w.advance(RUN_PUSH_START_AFTER_MS);
    w.state.phoneTakesAlerts = false;
    w.end();
    await w.settle();
    expect(w.sent.map((entry) => w.data(entry).event)).toEqual(["start", "end"]);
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

  it("a helper's, a teammate's, a pretend project's, a channel's, a shared room's, a harness's or a voice call's run moves an activity the app made, but starts none and tells no Android phone", async () => {
    for (const chat of [
      { ...PERSONS_CHAT, chatKind: "helper" },
      { ...PERSONS_CHAT, workerSession: true },
      { ...PERSONS_CHAT, pretend: true },
      { ...PERSONS_CHAT, onChannel: true },
      { ...PERSONS_CHAT, startedElsewhere: true },
      { ...PERSONS_CHAT, harness: true },
      { ...PERSONS_CHAT, voiceCallLive: true },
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

describe("no phone, no work", () => {
  it("with no phone registered, a run is not tracked, timed or read", async () => {
    const w = world();
    w.start();
    w.tool("exec");
    w.text("[*] Reading\nmore");
    await w.advance(RUN_PUSH_START_AFTER_MS + RUN_PUSH_MIN_INTERVAL_MS * 3);
    w.end();
    await w.settle();
    expect(w.sent).toEqual([]);
    expect(w.calls).toEqual({ chatFacts: 0, listLiveActivities: 0, listRegistrations: 0, timers: 0 });
  });

  it("an activity token for another chat alone does no work for this one", async () => {
    const w = world();
    w.state.activities = [activity("sams-iphone", { chatId: "agent:main:other" })];
    w.start();
    w.tool("exec");
    await w.advance(RUN_PUSH_START_AFTER_MS * 3);
    w.end();
    await w.settle();
    expect(w.sent).toEqual([]);
    expect(w.calls).toEqual({ chatFacts: 0, listLiveActivities: 0, listRegistrations: 0, timers: 0 });
  });

  it("a chat no start may come from is asked about once a run, not once a delta", async () => {
    const w = world();
    w.state.chat = { ...PERSONS_CHAT, harness: true };
    w.state.registrations = [android("sams-pixel")];
    w.start();
    for (let index = 0; index < 20; index += 1) {
      w.text(`line ${index}\n`);
    }
    await w.advance(RUN_PUSH_START_AFTER_MS * 2);
    w.end();
    await w.settle();
    expect(w.sent).toEqual([]);
    expect(w.calls.chatFacts).toBe(1);
    expect(w.calls.timers).toBe(0);
  });

  it("an activity the app registers mid-run is followed from its next event, and hears the end", async () => {
    const w = world();
    w.start();
    w.tool("exec");
    w.state.activities = [activity("sams-iphone")];
    w.tool("read");
    await w.advance(RUN_PUSH_START_AFTER_MS);
    w.end();
    await w.settle();
    expect(
      w.sent.map((entry) => [w.aps(entry).event, (w.aps(entry)["content-state"] as { label: string }).label]),
    ).toEqual([
      ["update", "Reading file"],
      ["end", "Done"],
    ]);
  });
});

describe("who a start is for", () => {
  it("no push-to-start and no Android start for a person already reading the chat elsewhere", async () => {
    const w = world();
    w.state.activities = [activity("sams-iphone", { chatId: undefined, token: "sam-start" })];
    w.state.registrations = [android("sams-pixel")];
    w.state.viewers = [{ deviceId: "sams-laptop", userId: "sam" }];
    w.start();
    await w.advance(RUN_PUSH_START_AFTER_MS);
    w.end();
    await w.settle();
    expect(w.sent).toEqual([]);
  });

  it("another person reading does not hold back this person's start", async () => {
    const w = world();
    w.state.registrations = [android("sams-pixel")];
    w.state.viewers = [{ deviceId: "alexs-laptop", userId: "alex" }];
    w.start();
    await w.advance(RUN_PUSH_START_AFTER_MS);
    expect(w.sent.map((entry) => w.data(entry).event)).toEqual(["start"]);
  });
});

describe("how much a run sends", () => {
  it("queues at most one step per chat: a waiting step sends the newest state", async () => {
    const w = world();
    w.state.activities = [activity("sams-iphone")];
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    w.state.answer = async () => {
      await held;
      return { ok: true, transport: "direct" };
    };
    w.start();
    w.tool("read");
    await w.advance(RUN_PUSH_START_AFTER_MS);
    // The first step is in flight; the next ones wait behind it, coalesced into one.
    w.tool("exec");
    const advancing = w.advance(RUN_PUSH_MIN_INTERVAL_MS * 3);
    w.tool("web_fetch");
    release();
    await advancing;
    await w.advance(RUN_PUSH_MIN_INTERVAL_MS);
    const labels = w.sent.map((entry) => (w.aps(entry)["content-state"] as { label: string }).label);
    expect(labels[0]).toBe("Reading file");
    expect(labels.at(-1)).toBe("Fetching page");
    expect(labels.length).toBeLessThanOrEqual(3);
  });

  it(`sends at most ${RUN_PUSH_MAX_STEPS_PER_RUN} steps a run, and still the end`, async () => {
    const w = world();
    w.state.activities = [activity("sams-iphone")];
    w.start();
    for (let index = 0; index < RUN_PUSH_MAX_STEPS_PER_RUN + 10; index += 1) {
      w.tool(index % 2 === 0 ? "read" : "exec");
      await w.advance(RUN_PUSH_MIN_INTERVAL_MS);
    }
    expect(w.sent).toHaveLength(RUN_PUSH_MAX_STEPS_PER_RUN);
    w.end();
    await w.settle();
    expect(w.sent).toHaveLength(RUN_PUSH_MAX_STEPS_PER_RUN + 1);
    expect(w.aps(w.sent.at(-1)!).event).toBe("end");
  });

  it("keeps the whole instance inside the minute's budget on the relay; every end still goes", async () => {
    const w = world();
    w.state.transport = "relay";
    w.state.answer = async () => ({ ok: true, transport: "relay" });
    const chats = Array.from({ length: 20 }, (_, index) => `agent:main:webchat:chat-${index}`);
    w.state.activities = chats.map((chatId, index) => activity(`phone-${index}`, { chatId, token: `t-${index}` }));
    for (const chatId of chats) {
      w.service.progress({ type: "start", chatId, runId: `r-${chatId}`, startedAtMs: w.state.nowMs });
      w.service.progress({ type: "tool", chatId, runId: `r-${chatId}`, toolName: "exec" });
    }
    await w.advance(RUN_PUSH_START_AFTER_MS);
    expect(w.sent).toHaveLength(RUN_PUSH_SENDS_PER_MINUTE.relay);
    for (const chatId of chats) {
      w.service.progress({ type: "end", chatId, runId: `r-${chatId}`, outcome: "done" });
    }
    await w.settle();
    expect(w.sent.filter((entry) => w.aps(entry).event === "end")).toHaveLength(chats.length);
  });

  it("holds steps back for a minute after the relay says 429", async () => {
    const w = world();
    w.state.transport = "relay";
    w.state.activities = [activity("sams-iphone")];
    w.state.answer = async () => ({ ok: false, transport: "relay", status: 429, reason: "rate-limited", gone: false });
    w.start();
    w.tool("read");
    await w.advance(RUN_PUSH_START_AFTER_MS);
    expect(w.sent).toHaveLength(1);
    w.state.answer = async () => ({ ok: true, transport: "relay" });
    for (let index = 0; index < 4; index += 1) {
      w.tool(index % 2 === 0 ? "exec" : "read");
      await w.advance(RUN_PUSH_MIN_INTERVAL_MS);
    }
    expect(w.sent).toHaveLength(1);
    await w.advance(RUN_PUSH_RATE_LIMITED_PAUSE_MS);
    w.tool("web_fetch");
    await w.advance(RUN_PUSH_MIN_INTERVAL_MS);
    expect(w.sent.length).toBeGreaterThan(1);
  });
});

describe("a relay that does not take a Live Activity's push", () => {
  it.each(["topic-not-allowed", "liveactivity-not-allowed"])(
    "%s is said once, then activities are skipped while Android goes on",
    async (reason) => {
      const w = world();
      w.state.transport = "relay";
      w.state.activities = [activity("sams-iphone")];
      w.state.registrations = [android("sams-pixel")];
      w.state.answer = async (sent) =>
        sent.message.family === "apns"
          ? { ok: false, transport: "relay", status: 403, reason, gone: false }
          : { ok: true, transport: "relay" };
      w.start();
      w.tool("read");
      await w.advance(RUN_PUSH_START_AFTER_MS);
      w.tool("exec");
      await w.advance(RUN_PUSH_MIN_INTERVAL_MS);
      w.end();
      await w.settle();
      expect(w.sent.filter((entry) => entry.message.family === "apns")).toHaveLength(1);
      expect(w.sent.filter((entry) => entry.message.family === "fcm").map((entry) => w.data(entry).event)).toEqual([
        "start",
        "update",
        "end",
      ]);
      const said = w.warn.mock.calls.filter(([, meta]) => meta?.evt === "push-run-relay-no-liveactivity");
      expect(said).toHaveLength(1);
      expect(said[0]?.[1]).toMatchObject({ status: 403, reason });
      // Not a gone token: the activity's row stays until its age.
      expect(w.state.activities).toHaveLength(1);
    },
  );

  it("an ActivityKit token up to 512 hex characters is sent through the relay", async () => {
    expect(RELAY_MAX_APNS_TOKEN_CHARS).toBe(512);
    const w = world();
    w.state.transport = "relay";
    w.state.answer = async () => ({ ok: true, transport: "relay" });
    const token = "a".repeat(RELAY_MAX_APNS_TOKEN_CHARS); // secret-scan-ok: a made-up value for the test
    w.state.activities = [activity("sams-iphone", { token })];
    w.start();
    await w.advance(RUN_PUSH_START_AFTER_MS);
    w.end();
    await w.settle();
    expect(w.sent.map((entry) => [entry.target.token, w.aps(entry).event])).toEqual([
      [token, "update"],
      [token, "end"],
    ]);
    expect(w.warn).not.toHaveBeenCalled();
  });

  it("an ActivityKit token longer than 512 hex characters is not sent through the relay", async () => {
    const w = world();
    w.state.transport = "relay";
    w.state.answer = async () => ({ ok: true, transport: "relay" });
    w.state.activities = [activity("sams-iphone", { token: "a".repeat(RELAY_MAX_APNS_TOKEN_CHARS + 1) })];
    w.start();
    await w.advance(RUN_PUSH_START_AFTER_MS);
    w.end();
    await w.settle();
    expect(w.sent).toEqual([]);
    const said = w.warn.mock.calls.filter(([, meta]) => meta?.evt === "push-run-relay-token-too-long");
    expect(said).toHaveLength(1);
    expect(said[0]?.[1]).toMatchObject({ chars: RELAY_MAX_APNS_TOKEN_CHARS + 1 });
  });
});

describe("loose ends", () => {
  it("an end that did not reach an activity keeps its token for a later try or its age", async () => {
    const w = world();
    w.state.activities = [activity("sams-iphone")];
    w.state.answer = async () => ({
      ok: false,
      transport: "direct",
      status: 500,
      reason: "InternalServerError",
      gone: false,
    });
    w.start();
    w.end();
    await w.settle();
    expect(w.state.activities).toHaveLength(1);
  });

  it("a step of a run never seen to start (a restart under it) is not lost", async () => {
    const w = world();
    w.state.activities = [activity("sams-iphone")];
    w.tool("web_search");
    await w.advance(RUN_PUSH_START_AFTER_MS);
    expect((w.aps(w.sent[0])["content-state"] as { label: string }).label).toBe("Searching the web");
  });

  it("logs once with device and reason when a run push cannot go because its family is off", async () => {
    const w = world();
    w.state.apnsConfigured = false;
    w.state.activities = [activity("sams-iphone")];
    w.start();
    w.tool("read");
    await w.advance(RUN_PUSH_START_AFTER_MS);
    w.tool("exec");
    await w.advance(RUN_PUSH_MIN_INTERVAL_MS);
    w.end();
    await w.settle();

    expect(w.sent).toEqual([]);
    const familyOff = w.warn.mock.calls.filter(([, meta]) => meta?.evt === "push-run-family-off");
    expect(familyOff).toHaveLength(1);
    expect(familyOff[0]?.[1]).toEqual({
      evt: "push-run-family-off",
      device: "sams-iphone",
      family: "apns",
      kind: "apns",
      reason: "apns is not configured",
    });
    expect(JSON.stringify(w.warn.mock.calls)).not.toContain("sams-iphone-activity");
  });
});
