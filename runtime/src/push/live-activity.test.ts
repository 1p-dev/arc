import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildLiveActivityPush,
  buildRunFcmMessage,
  LIVE_ACTIVITY_ENDED_FOR_SEC,
  newestProgressNote,
  type RunProgress,
  runCollapseKey,
  runContentState,
  runLabel,
  swiftDate,
} from "./live-activity.js";
import { pushChatRef } from "./notification.js";
import { runToolLabel, runToolLabelWithoutPreview } from "./run-labels.js";

const NOW_MS = 1_700_000_000_000;
const NOW_SEC = NOW_MS / 1000;
const facts = { instanceOrigin: "https://arc.example.com", nowMs: NOW_MS };
/** A made-up 32-byte key, base64url, as `push.register` answers one. */
const REF_KEY = Buffer.alloc(32, 7).toString("base64url");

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
      JSON.stringify(
        buildLiveActivityPush({ event: "update", progress: going, previewAllowed: false, facts, refKey: REF_KEY }),
      ),
    ).not.toContain("hotels");
  });

  it("a tool the table does not know reads Working without a preview, and its own name with one", () => {
    const mcp = { ...going, toolName: "acme_crm_lookup_customer", note: undefined };
    expect(runLabel(mcp, false)).toBe("Working");
    expect(runLabel(mcp, true)).toBe("Acme crm lookup customer");
    expect(runLabel({ ...mcp, toolName: "harness_edit" }, false)).toBe("Edit");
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
    const message = buildLiveActivityPush({
      event: "update",
      progress: going,
      previewAllowed: false,
      facts,
      refKey: REF_KEY,
    });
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
    const message = buildLiveActivityPush({
      event: "end",
      progress: ended,
      previewAllowed: false,
      facts,
      refKey: REF_KEY,
    });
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
      refKey: REF_KEY,
      start: { accountId: "acct-1" },
    });
    const aps = apsOf(message.payload);
    expect(aps["attributes-type"]).toBe("RunActivityAttributes");
    expect(aps.attributes).toEqual({
      accountId: "acct-1",
      chatRef: pushChatRef(REF_KEY, going.chatId),
      agentName: "Ready",
      title: "",
    });
    expect(aps.alert).toEqual({ title: "Ready", body: "Working" });
    expect(JSON.stringify(message)).not.toContain("Lisbon");
    const withPreview = buildLiveActivityPush({
      event: "start",
      progress: going,
      previewAllowed: true,
      facts,
      refKey: REF_KEY,
    });
    expect((apsOf(withPreview.payload).attributes as Record<string, unknown>).title).toBe("Plan the trip to Lisbon");
  });

  it("never carries the session key, with or without a preview", () => {
    for (const event of ["start", "update", "end"] as const) {
      for (const previewAllowed of [false, true]) {
        const message = buildLiveActivityPush({ event, progress: going, previewAllowed, facts, refKey: REF_KEY });
        expect(JSON.stringify(message)).not.toContain(going.chatId);
        expect(JSON.stringify(message)).not.toContain("6f0c2d5e");
      }
    }
  });

  it("a title with a preview is one plain line, clamped", () => {
    const long = { ...going, chatTitle: `**Plan** the trip\n${"x".repeat(400)}` };
    const message = buildLiveActivityPush({
      event: "start",
      progress: long,
      previewAllowed: true,
      facts,
      refKey: REF_KEY,
    });
    const title = String((apsOf(message.payload).attributes as Record<string, unknown>).title);
    expect(title).toBe("Plan the trip");
  });
});

describe("the FCM data message", () => {
  const build = (event: "start" | "update" | "end", progress: RunProgress = going, previewAllowed = false) =>
    buildRunFcmMessage({ token: "fcm-token", refKey: REF_KEY, event, progress, previewAllowed, facts });

  it("is a data message only, every value a string, one keyed collapse key per chat", () => {
    const message = build("update");
    expect(message.message).not.toHaveProperty("notification");
    const data = message.message.data as Record<string, unknown>;
    expect(Object.values(data).every((value) => typeof value === "string")).toBe(true);
    expect(data).toMatchObject({
      kind: "run",
      event: "update",
      instance: "https://arc.example.com",
      chatRef: pushChatRef(REF_KEY, going.chatId),
      runId: "run-1",
      phase: "streaming",
      label: "Searching the web",
      agentName: "Ready",
      startedAt: String(going.startedAtMs),
    });
    expect(data).not.toHaveProperty("title");
    expect(data).not.toHaveProperty("chatId");
    expect(JSON.stringify(message)).not.toContain(going.chatId);
    const collapse = (message.message.android as Record<string, unknown>).collapse_key;
    expect(collapse).toBe(runCollapseKey(REF_KEY, going.chatId));
    expect(collapse).toBe((build("end").message.android as Record<string, unknown>).collapse_key);
    // Keyed: a plain hash of the key, which anyone could match a guessed key against, is not it.
    expect(collapse).not.toBe(createHash("sha256").update(`run:${going.chatId}`).digest("hex").slice(0, 32));
    // Another phone's key, another collapse key.
    expect(runCollapseKey(Buffer.alloc(32, 9).toString("base64url"), going.chatId)).not.toBe(collapse);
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

describe("Object.prototype keys in RUN_TOOL_LABELS (T-1213)", () => {
  const PROTO_TOOL_NAMES = [
    "constructor",
    "__proto__",
    "toString",
    "hasOwnProperty",
    "valueOf",
    "Constructor",
    "ToString",
    "CONSTRUCTOR",
  ];

  it("falls back to a plain string label with preview, and Working without preview", () => {
    for (const name of PROTO_TOOL_NAMES) {
      const withPreview = runToolLabel(name);
      expect(typeof withPreview, name).toBe("string");
      expect(withPreview.trim().length, name).toBeGreaterThan(0);
      expect(runToolLabelWithoutPreview(name), name).toBe("Working");

      const noPreviewState = JSON.parse(
        JSON.stringify(runContentState({ ...going, toolName: name, note: undefined }, false)),
      ) as Record<string, unknown>;
      expect(noPreviewState.label, name).toBe("Working");

      const previewState = JSON.parse(
        JSON.stringify(runContentState({ ...going, toolName: name, note: undefined }, true)),
      ) as Record<string, unknown>;
      expect(previewState.label, name).toBe(withPreview);
    }
    expect(runToolLabel("constructor")).toBe("Constructor");
    expect(runToolLabel("toString")).toBe("ToString");
    expect(runToolLabel("hasOwnProperty")).toBe("HasOwnProperty");
  });
});
