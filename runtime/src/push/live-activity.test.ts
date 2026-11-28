import { describe, expect, it } from "vitest";
import {
  buildLiveActivityPush,
  buildRunFcmMessage,
  LIVE_ACTIVITY_ENDED_FOR_SEC,
  newestProgressNote,
  type RunProgress,
  runContentState,
  runLabel,
  swiftDate,
} from "./live-activity.js";

const NOW_MS = 1_700_000_000_000;
const NOW_SEC = NOW_MS / 1000;
const facts = { instanceOrigin: "https://arc.example.com", nowMs: NOW_MS };

const going: RunProgress = {
  chatId: "agent:main:webchat:6f0c2d5e",
  runId: "run-1",
  phase: "streaming",
  agentName: "Ready",
  chatTitle: "Plan the trip to Lisbon",
  toolName: "web_search",
  note: "Comparing the three hotels near the river",
  newest: "note",
  startedAtMs: NOW_MS - 65_000,
};

function apsOf(payload: Record<string, unknown>): Record<string, unknown> {
  return payload.aps as Record<string, unknown>;
}

describe("the content state is the app's RunActivityAttributes.ContentState", () => {
  it("has exactly its four fields, with Swift's default date coding (seconds since 2001)", () => {
    const ended = { ...going, phase: "done" as const, endedAtMs: NOW_MS };
    const state = runContentState(ended, false);
    expect(Object.keys(state).toSorted()).toEqual(["endedAt", "label", "phase", "startedAt"]);
    expect(state.startedAt).toBe(swiftDate(NOW_MS - 65_000));
    expect(state.endedAt).toBe(NOW_SEC - 978_307_200);
    expect(state.phase).toBe("done");
  });

  it("leaves endedAt out while the run goes, which Swift reads as nil", () => {
    expect(runContentState(going, false)).not.toHaveProperty("endedAt");
  });

  it("names a phase the app knows, and only those", () => {
    for (const phase of ["working", "streaming", "done", "stopped", "failed"] as const) {
      expect(runContentState({ ...going, phase }, false).phase).toBe(phase);
    }
  });
});

describe("what the label says", () => {
  it("without a preview: the tool's label, never the agent's words", () => {
    expect(runLabel(going, false)).toBe("Searching the web");
    expect(
      JSON.stringify(buildLiveActivityPush({ event: "update", progress: going, previewAllowed: false, facts })),
    ).not.toContain("hotels");
  });

  it("with a preview: the newest progress note when it came after the tool", () => {
    expect(runLabel(going, true)).toBe("Comparing the three hotels near the river");
    expect(runLabel({ ...going, newest: "tool" }, true)).toBe("Searching the web");
  });

  it("the engine's own fallbacks when there is no tool and no note", () => {
    expect(runLabel({ ...going, toolName: undefined, note: undefined, phase: "working" }, false)).toBe("Thinking");
    expect(runLabel({ ...going, toolName: undefined, note: undefined, phase: "streaming" }, false)).toBe("Writing");
  });

  it("an ended run reads how it ended", () => {
    expect(runLabel({ ...going, phase: "stopped" }, true)).toBe("Stopped");
    expect(runLabel({ ...going, phase: "failed" }, true)).toBe("Failed");
    expect(runLabel({ ...going, phase: "done" }, true)).toBe("Done");
  });

  it("reads only whole notes: the line still arriving is not one", () => {
    expect(newestProgressNote("[*] Reading the brief\n[*] Compar")).toBe("Reading the brief");
    expect(newestProgressNote("Hello\n[*] Done reading\nNow")).toBe("Done reading");
    expect(newestProgressNote("No notes here\nat all")).toBeUndefined();
  });
});

describe("the APNs liveactivity push", () => {
  it("an update: event, timestamp, content-state and a stale date, at low priority", () => {
    const message = buildLiveActivityPush({ event: "update", progress: going, previewAllowed: false, facts });
    expect(message).toMatchObject({ family: "apns", pushType: "liveactivity", priority: "5" });
    expect(message.collapseId).toBeUndefined();
    const aps = apsOf(message.payload);
    expect(aps).toEqual({
      timestamp: NOW_SEC,
      event: "update",
      "content-state": runContentState(going, false),
      "stale-date": NOW_SEC + 120,
    });
    expect(Object.keys(message.payload)).toEqual(["aps"]);
  });

  it("an end: a dismissal date a few seconds ahead, at high priority, kept by Apple for an hour", () => {
    const ended = { ...going, phase: "stopped" as const, endedAtMs: NOW_MS };
    const message = buildLiveActivityPush({ event: "end", progress: ended, previewAllowed: false, facts });
    const aps = apsOf(message.payload);
    expect(aps.event).toBe("end");
    expect(aps["dismissal-date"]).toBe(NOW_SEC + LIVE_ACTIVITY_ENDED_FOR_SEC);
    expect(aps).not.toHaveProperty("stale-date");
    expect(message.priority).toBe("10");
    expect(message.expiresAtSec).toBe(NOW_SEC + 3600);
  });

  it("a push-to-start: the attributes the app's type decodes, a fixed alert, and no title without a preview", () => {
    const message = buildLiveActivityPush({
      event: "start",
      progress: going,
      previewAllowed: false,
      facts,
      start: { accountId: "acct-1" },
    });
    const aps = apsOf(message.payload);
    expect(aps["attributes-type"]).toBe("RunActivityAttributes");
    expect(aps.attributes).toEqual({ accountId: "acct-1", chatId: going.chatId, agentName: "Ready", title: "" });
    expect(aps.alert).toEqual({ title: "Ready", body: "Working" });
    expect(JSON.stringify(message)).not.toContain("Lisbon");
    const withPreview = buildLiveActivityPush({ event: "start", progress: going, previewAllowed: true, facts });
    expect((apsOf(withPreview.payload).attributes as Record<string, unknown>).title).toBe("Plan the trip to Lisbon");
  });
});

describe("the FCM data message", () => {
  const build = (event: "start" | "update" | "end", progress: RunProgress = going, previewAllowed = false) =>
    buildRunFcmMessage({ token: "fcm-token", event, progress, previewAllowed, facts });

  it("is a data message only, every value a string, one collapse key per chat", () => {
    const message = build("update");
    expect(message.message).not.toHaveProperty("notification");
    const data = message.message.data as Record<string, unknown>;
    expect(Object.values(data).every((value) => typeof value === "string")).toBe(true);
    expect(data).toMatchObject({
      kind: "run",
      event: "update",
      instance: "https://arc.example.com",
      chatId: going.chatId,
      runId: "run-1",
      phase: "streaming",
      label: "Searching the web",
      agentName: "Ready",
      startedAt: String(going.startedAtMs),
    });
    expect(data).not.toHaveProperty("title");
    expect((message.message.android as Record<string, unknown>).collapse_key).toBe(
      (build("end").message.android as Record<string, unknown>).collapse_key,
    );
  });

  it("is high priority only for the start and the end", () => {
    const priority = (event: "start" | "update" | "end") =>
      (build(event).message.android as Record<string, unknown>).priority;
    expect(priority("start")).toBe("HIGH");
    expect(priority("update")).toBe("NORMAL");
    expect(priority("end")).toBe("HIGH");
  });

  it("carries the agent's words and the chat's title only with a preview", () => {
    expect(JSON.stringify(build("update"))).not.toContain("hotels");
    const data = build("update", going, true).message.data as Record<string, unknown>;
    expect(data.label).toBe("Comparing the three hotels near the river");
    expect(data.title).toBe("Plan the trip to Lisbon");
  });
});
