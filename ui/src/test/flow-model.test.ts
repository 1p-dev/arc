import { describe, expect, it } from "vitest";
import type { FlowRun } from "@flowdown/types.js";
import type { FlowSummary, FlowTriggerSummary } from "@/hooks/useFlows";
import {
  acceptedBuildsByFlow,
  attentionSummary,
  buildForNextRun,
  compareFlowsInGroup,
  deriveFlowHealth,
  describeCron,
  describeTrigger,
  flowTriggerKinds,
  matchesFlowQuery,
  matchesTriggerFilter,
  runsByFlow,
  toWorkspaceRelative,
  waitingAsksByRun,
  type FlowBuildSummary,
  type FlowPendingAsk,
} from "@/pages/flows/flow-model";
import { flowEditorHref, flowFolderHref, flowPageHref, legacyFlowLink, triggerProviderLink } from "@/pages/flows/flow-links";
import { relativeTime } from "@/pages/flows/flow-format";

function trigger(overrides: Partial<FlowTriggerSummary> = {}): FlowTriggerSummary {
  return {
    subscriptionId: "sub-1",
    type: "cron",
    state: "active",
    declaration: { schedule: "0 9 * * *" },
    registeredAt: 1,
    fireCount: 0,
    nextFireAt: null,
    ...overrides,
  };
}

function flow(overrides: Partial<FlowSummary> = {}): FlowSummary {
  return {
    name: "Daily report",
    description: "Sends the morning report",
    shape: "state-machine",
    path: "/home/u/.1p/workspaces/ws-a/flows/daily-report/FLOW.md",
    workspaceId: "ws-a",
    workspaceName: "Main",
    stepCount: 2,
    steps: [],
    triggers: [trigger()],
    unregisteredTriggerCount: 0,
    modifiedAt: Date.parse("2026-10-01T00:00:00Z"),
    ...overrides,
  };
}

function run(overrides: Partial<FlowRun> = {}): FlowRun {
  return {
    id: "run-1",
    flowName: "Daily report",
    flowPath: "/home/u/.1p/workspaces/ws-a/flows/daily-report/FLOW.md",
    status: "completed",
    parentRunId: null,
    callerStep: null,
    depth: 0,
    currentStep: null,
    activeDispatchId: null,
    currentAttempt: 0,
    inputs: {},
    steps: {},
    waitState: null,
    triggeredBy: { kind: "cron", ref: "sub-1" },
    agentId: "main",
    sessionId: "s",
    workspaceId: "ws-a",
    projectId: "p",
    mode: "live",
    shape: "state-machine",
    startedAt: "2026-10-13T08:00:00Z",
    updatedAt: "2026-10-13T08:01:00Z",
    completedAt: "2026-10-13T08:01:00Z",
    eventCount: 3,
    errorCount: 0,
    retryCount: 0,
    ...overrides,
  };
}

const BUILD: FlowBuildSummary = {
  id: "build-2",
  workspaceId: "ws-a",
  flowName: "Daily report",
  flowPath: "/x/FLOW.md",
  sourceHash: "abc",
  status: "built",
  createdAt: "2026-10-02T00:00:00Z",
};

const NO_ASKS = new Map<string, FlowPendingAsk>();

describe("schedules in words", () => {
  it("says the shapes schedules use", () => {
    expect(describeCron("0 9 * * *")).toBe("Every day at 09:00");
    expect(describeCron("30 8 * * 1-5")).toBe("Weekdays at 08:30");
    expect(describeCron("0 10 * * 0,6")).toBe("Weekends at 10:00");
    expect(describeCron("0 9 * * 1")).toBe("Mondays at 09:00");
    expect(describeCron("0 9 * * 1,4")).toBe("Mondays and Thursdays at 09:00");
    expect(describeCron("0 9,17 * * *")).toBe("Every day at 09:00 and 17:00");
    expect(describeCron("*/15 * * * *")).toBe("Every 15 minutes");
    expect(describeCron("* * * * *")).toBe("Every minute");
    expect(describeCron("0 * * * *")).toBe("Every hour");
    expect(describeCron("5 * * * *")).toBe("Every hour at :05");
    expect(describeCron("0 */6 * * *")).toBe("Every 6 hours");
    expect(describeCron("0 9 1 * *")).toBe("Monthly on day 1 at 09:00");
  });

  it("answers null for anything rarer, so the expression shows instead of a wrong sentence", () => {
    expect(describeCron("0 9 * 1 *")).toBeNull();
    expect(describeCron("0 9 1 * 1")).toBeNull();
    expect(describeCron("0 0 9 * * *")).toBeNull();
    expect(describeCron("@daily")).toBeNull();
    expect(describeCron("61 9 * * *")).toBeNull();
  });

  it("describes each trigger kind, keeping the raw schedule beside its words", () => {
    expect(describeTrigger(trigger())).toEqual({ label: "Every day at 09:00", detail: "0 9 * * *" });
    expect(describeTrigger(trigger({ declaration: { schedule: "0 9 * * *", timezone: "Europe/London" } })).label)
      .toBe("Every day at 09:00 (Europe/London)");
    expect(describeTrigger(trigger({ declaration: { schedule: "0 9 * 1 *" } }))).toEqual({ label: "On a schedule", detail: "0 9 * 1 *" });
    expect(describeTrigger(trigger({ declaration: { scheduleText: "Every weekday morning" } })).label).toBe("Every weekday morning");
    expect(describeTrigger(trigger({ type: "event", declaration: { eventType: "email.received" } })).label).toBe("On email.received");
    expect(describeTrigger(trigger({ type: "event", declaration: { filter: { source: "channel", channel: "telegram" } } })).label)
      .toBe("When a message arrives on telegram");
    expect(describeTrigger(trigger({ type: "event", declaration: { description: "When a refund request arrives" } })).label)
      .toBe("When a refund request arrives");
    expect(describeTrigger(trigger({ type: "webhook", declaration: {} })).label).toBe("When its webhook is called");
    expect(describeTrigger(trigger({ type: "poller", declaration: { probe: { kind: "http" } } }))).toEqual({
      label: "When a watcher sees a change",
      detail: "http",
    });
  });
});

describe("a flow's health", () => {
  it("is ready with nothing wrong, and keeps the last ten outcomes oldest first", () => {
    const runs = Array.from({ length: 12 }, (_, i) =>
      run({ id: `r${i}`, status: i === 11 ? "failed" : "completed", completedAt: `2026-10-${String(i + 1).padStart(2, "0")}T00:00:00Z` }));
    const health = deriveFlowHealth({ flow: flow(), build: BUILD, runs, asks: NO_ASKS });
    // The newest run (r11) failed, so it needs attention.
    expect(health.group).toBe("attention");
    expect(health.reasons.map((r) => r.kind)).toEqual(["failing"]);
    expect(health.reasons[0].runId).toBe("r11");
    expect(health.recentOutcomes).toHaveLength(10);
    expect(health.recentOutcomes.at(-1)).toBe("failed");

    const ok = deriveFlowHealth({ flow: flow(), build: BUILD, runs: [run()], asks: NO_ASKS });
    expect(ok.group).toBe("ready");
    expect(ok.reasons).toEqual([]);
    expect(ok.lastRun?.id).toBe("run-1");
  });

  it("leaves acceptance test runs out of its health", () => {
    const health = deriveFlowHealth({
      flow: flow(),
      build: BUILD,
      runs: [run({ id: "smoke", status: "failed", triggeredBy: { kind: "validation", ref: "flow.build.acceptance_smoke" } })],
      asks: NO_ASKS,
    });
    expect(health.group).toBe("ready");
    expect(health.lastRun).toBeUndefined();
    expect(health.recentOutcomes).toEqual([]);
  });

  it("is waiting when a live run holds an open human ask, and says the question", () => {
    const asks = waitingAsksByRun([
      { correlationId: "c1", kind: "human", ownerRunId: "live", goal: "Approve the refund?", status: "open", createdAt: "2026-10-13T08:00:00Z" },
      { correlationId: "c2", kind: "agent", ownerRunId: "other", goal: "x", status: "open", createdAt: "2026-10-13T08:00:00Z" },
      { correlationId: "c3", kind: "human", ownerRunId: "done", goal: "y", status: "completed", createdAt: "2026-10-13T08:00:00Z" },
    ]);
    expect([...asks.keys()]).toEqual(["live"]);
    const health = deriveFlowHealth({
      flow: flow(),
      build: BUILD,
      runs: [run({ id: "live", status: "running", completedAt: null })],
      asks,
    });
    expect(health.group).toBe("attention");
    expect(health.reasons[0]).toMatchObject({ kind: "waiting", detail: "Approve the refund?", runId: "live" });
    expect(health.waiting?.run.id).toBe("live");
  });

  it("is running while a run is live and nothing needs the operator", () => {
    const health = deriveFlowHealth({ flow: flow(), build: BUILD, runs: [run({ status: "running", completedAt: null })], asks: NO_ASKS });
    expect(health.group).toBe("running");
    expect(health.liveRuns).toHaveLength(1);
  });

  it("is not accepted without a build, in a group of its own, except for a flow that runs in its chat", () => {
    const unbuilt = deriveFlowHealth({ flow: flow(), runs: [], asks: NO_ASKS });
    expect(unbuilt.reasons.map((r) => r.kind)).toEqual(["not-accepted"]);
    // A stage, not an alarm: it does not join Needs attention on its own.
    expect(unbuilt.group).toBe("unaccepted");
    // A failing run still puts it in Needs attention, for the failure.
    const failing = deriveFlowHealth({ flow: flow(), runs: [run({ status: "failed" })], asks: NO_ASKS });
    expect(failing.group).toBe("attention");
    expect(attentionSummary([failing]).map((entry) => entry.label)).toEqual(["1 failing"]);
    // When the builds read could not say, no build is not a claim.
    const unknown = deriveFlowHealth({ flow: flow(), buildKnown: false, runs: [], asks: NO_ASKS });
    expect(unknown.needsBuild).toBe(false);
    expect(unknown.group).toBe("ready");
    expect(deriveFlowHealth({ flow: flow({ shape: "agent" }), runs: [], asks: NO_ASKS }).needsBuild).toBe(true);
    const chat = deriveFlowHealth({ flow: flow({ shape: "llm-stepped" }), runs: [], asks: NO_ASKS });
    expect(chat.needsBuild).toBe(false);
    expect(chat.group).toBe("ready");
  });

  it("is off when it has triggers and none is on, and ready with no triggers at all", () => {
    expect(deriveFlowHealth({ flow: flow({ triggers: [trigger({ state: "disabled" })] }), build: BUILD, runs: [], asks: NO_ASKS }).group)
      .toBe("off");
    expect(deriveFlowHealth({ flow: flow({ triggers: [] }), build: BUILD, runs: [], asks: NO_ASKS }).group).toBe("ready");
  });

  it("orders its reasons by urgency, unreadable first", () => {
    const health = deriveFlowHealth({
      flow: flow({ parseError: "Bad heading", unregisteredTriggerCount: 2, triggers: [trigger({ lastError: "boom" })] }),
      runs: [run({ status: "failed" })],
      asks: NO_ASKS,
    });
    expect(health.reasons.map((r) => r.kind)).toEqual(["unreadable", "failing", "trigger-error", "not-accepted", "unregistered"]);
    expect(attentionSummary([health]).map((entry) => entry.label)).toEqual(["1 can't be read"]);
  });

  it("knows the soonest next fire among the triggers that are on", () => {
    const health = deriveFlowHealth({
      flow: flow({ triggers: [
        trigger({ subscriptionId: "a", nextFireAt: 5000 }),
        trigger({ subscriptionId: "b", nextFireAt: 3000 }),
        trigger({ subscriptionId: "c", state: "disabled", nextFireAt: 1000 }),
      ] }),
      build: BUILD,
      runs: [],
      asks: NO_ASKS,
    });
    expect(health.nextFireAt).toBe(3000);
    expect(health.triggersOn).toBe(2);
  });
});

describe("builds, runs and the list's filters", () => {
  it("takes the first built row per flow, the order a run starts from", () => {
    const builds = acceptedBuildsByFlow([
      { ...BUILD, id: "failed-newer", status: "failed" },
      { ...BUILD, id: "accepted" },
      { ...BUILD, id: "older" },
      { ...BUILD, id: "other-flow", flowName: "Other" },
    ]);
    expect(builds.get("ws-a::Daily report")?.id).toBe("accepted");
    expect(builds.get("ws-a::Other")?.id).toBe("other-flow");
  });

  it("skips retired builds of a deleted flow, returning none when only retired builds exist and picking a live one after", () => {
    const retiredOnly = acceptedBuildsByFlow([
      { ...BUILD, id: "retired-1", retiredAt: "2026-10-03T00:00:00Z" },
      { ...BUILD, id: "retired-2", retiredAt: "2026-10-02T12:00:00Z" },
    ]);
    expect(retiredOnly.get("ws-a::Daily report")).toBeUndefined();

    const retiredBeforeLive = acceptedBuildsByFlow([
      { ...BUILD, id: "retired-newer", retiredAt: "2026-10-03T00:00:00Z" },
      { ...BUILD, id: "live-current", retiredAt: null },
      { ...BUILD, id: "live-older" },
    ]);
    expect(retiredBeforeLive.get("ws-a::Daily report")?.id).toBe("live-current");

    expect(
      buildForNextRun([
        { status: "built", retiredAt: "2026-10-03T00:00:00Z" },
      ]),
    ).toBeUndefined();
    expect(
      buildForNextRun([
        { id: "retired", status: "built", retiredAt: "2026-10-03T00:00:00Z" },
        { id: "live", status: "built", retiredAt: null },
      ])?.id,
    ).toBe("live");
  });

  it("groups runs per flow in the order they came", () => {
    const grouped = runsByFlow([run({ id: "a" }), run({ id: "b", flowName: "Other" }), run({ id: "c" })]);
    expect(grouped.get("ws-a::Daily report")?.map((r) => r.id)).toEqual(["a", "c"]);
  });

  it("filters by trigger kind, counting a flow with none as started by hand", () => {
    expect([...flowTriggerKinds(flow({ triggers: [] }))]).toEqual(["manual"]);
    expect(matchesTriggerFilter(flow(), "schedule")).toBe(true);
    expect(matchesTriggerFilter(flow(), "event")).toBe(false);
    expect(matchesTriggerFilter(flow({ triggers: [trigger({ type: "webhook" })] }), "webhook")).toBe(true);
  });

  it("searches names, descriptions, workspaces and triggers in words", () => {
    expect(matchesFlowQuery(flow(), "morning")).toBe(true);
    expect(matchesFlowQuery(flow(), "every day")).toBe(true);
    expect(matchesFlowQuery(flow(), "main")).toBe(true);
    expect(matchesFlowQuery(flow(), "invoices")).toBe(false);
  });

  it("puts the newest activity first, and off flows by name", () => {
    const older = { flow: flow({ name: "B" }), health: deriveFlowHealth({ flow: flow({ name: "B", modifiedAt: 1 }), build: BUILD, runs: [], asks: NO_ASKS }) };
    const newer = { flow: flow({ name: "A" }), health: deriveFlowHealth({ flow: flow({ name: "A", modifiedAt: 2 }), build: BUILD, runs: [run()], asks: NO_ASKS }) };
    expect([older, newer].sort(compareFlowsInGroup).map((row) => row.flow.name)).toEqual(["A", "B"]);
  });
});

describe("links", () => {
  it("gives a flow its own page, with tabs in the path", () => {
    expect(flowPageHref({ workspaceId: "ws a", name: "Daily report" })).toBe("/manage/flows/flow/ws%20a/Daily%20report");
    expect(flowPageHref({ workspaceId: "ws-a", name: "x" }, "runs")).toBe("/manage/flows/flow/ws-a/x/runs");
  });

  it("sends the old library link to the flow's page", () => {
    expect(legacyFlowLink(new URLSearchParams("flow=Daily%20report&ws=ws-a"))).toBe("/manage/flows/flow/ws-a/Daily%20report");
    expect(legacyFlowLink(new URLSearchParams("ws=ws-a"))).toBeNull();
  });

  it("opens the flow's folder in Files and its editing chat with a fixed session", () => {
    expect(flowFolderHref("ws-a", flow().path)).toBe("/workspaces/ws-a?path=flows%2Fdaily-report");
    const href = flowEditorHref(flow());
    expect(href).toBe(flowEditorHref(flow()));
    expect(href).toMatch(/^\/chat\/agent\/main\/aa\/flow-edit-ws-a-flows-daily-report-flow-md\?/);
    expect(new URL(href, "https://x").searchParams.get("flowEdit")).toBe("flows/daily-report/FLOW.md");
    expect(new URL(flowEditorHref(flow(), { autoStart: true }), "https://x").searchParams.get("autoStart")).toBe("1");
  });

  it("strips project workspace roots while keeping agent workspaces, a workspace named projects, and Windows paths intact", () => {
    const projectUuid = "a1b2c3d4-e5f6-47a8-9b0c-1d2e3f4a5b6c";
    const projectFlow = `/home/u/workspaces/projects/${projectUuid}/flows/room-check/FLOW.md`;
    const shortProjectFlow = "/home/u/workspaces/projects/alpha/flows/room-check/FLOW.md";
    const projectProvider = `/home/u/workspaces/projects/${projectUuid}/trigger-providers/inbox-poller/PROVIDER.md`;
    const projectRootConfig = `/home/u/workspaces/projects/${projectUuid}/settings/webhook.json`;
    const agentFlow = "/home/u/workspaces/main/flows/daily-report/FLOW.md";
    const agentFlowNamedProjects = "/home/u/workspaces/main/flows/projects/FLOW.md";
    const projectsNamedWsFlow = "/home/u/workspaces/projects/flows/daily-report/FLOW.md";
    const projectsNamedWsNestedFlow = "/home/u/workspaces/projects/flows/flows/FLOW.md";
    const projectsNamedWsProvider = "/home/u/workspaces/projects/trigger-providers/inbox-poller/PROVIDER.md";
    const projectsNamedWsLegacyProvider = "/home/u/workspaces/projects/providers/inbox-poller/config.json";
    const projectsNamedWsCustomDir = "/home/u/workspaces/projects/settings/webhook.json";
    const projectsNamedWsRootFile = "/home/u/workspaces/projects/bindings.json";
    const winProjectFlow = `C:\\Users\\alice\\.arc\\workspaces\\projects\\${projectUuid}\\flows\\room-check\\FLOW.md`;
    const winAgentFlow = "C:\\Users\\alice\\.arc\\workspaces\\main\\flows\\daily-report\\FLOW.md";
    const winProjectsNamedWsFlow = "C:\\Users\\alice\\.arc\\workspaces\\projects\\flows\\daily-report\\FLOW.md";

    expect(toWorkspaceRelative(projectFlow)).toBe("flows/room-check/FLOW.md");
    expect(toWorkspaceRelative(shortProjectFlow)).toBe("flows/room-check/FLOW.md");
    expect(toWorkspaceRelative(projectProvider)).toBe("trigger-providers/inbox-poller/PROVIDER.md");
    expect(toWorkspaceRelative(projectRootConfig)).toBe("settings/webhook.json");
    expect(toWorkspaceRelative(agentFlow)).toBe("flows/daily-report/FLOW.md");
    expect(toWorkspaceRelative(agentFlowNamedProjects)).toBe("flows/projects/FLOW.md");
    expect(toWorkspaceRelative(projectsNamedWsFlow)).toBe("flows/daily-report/FLOW.md");
    expect(toWorkspaceRelative(projectsNamedWsNestedFlow)).toBe("flows/flows/FLOW.md");
    expect(toWorkspaceRelative(projectsNamedWsProvider)).toBe("trigger-providers/inbox-poller/PROVIDER.md");
    expect(toWorkspaceRelative(projectsNamedWsLegacyProvider)).toBe("providers/inbox-poller/config.json");
    expect(toWorkspaceRelative(projectsNamedWsCustomDir)).toBe("settings/webhook.json");
    expect(toWorkspaceRelative(projectsNamedWsRootFile)).toBe("bindings.json");
    expect(toWorkspaceRelative(winProjectFlow)).toBe("flows/room-check/FLOW.md");
    expect(toWorkspaceRelative(winAgentFlow)).toBe("flows/daily-report/FLOW.md");
    expect(toWorkspaceRelative(winProjectsNamedWsFlow)).toBe("flows/daily-report/FLOW.md");
    expect(toWorkspaceRelative("flows/room-check/FLOW.md")).toBe("flows/room-check/FLOW.md");
    expect(toWorkspaceRelative("(channel-adapter: telegram/default)")).toBe("(channel-adapter: telegram/default)");

    // Workspaces registered outside /workspaces/ still strip cleanly up to flows/ or trigger-providers/.
    expect(toWorkspaceRelative("/srv/team/client-a/flows/room-check/FLOW.md"))
      .toBe("flows/room-check/FLOW.md");
    expect(toWorkspaceRelative("/srv/flows/client-a/flows/room-check/FLOW.md"))
      .toBe("flows/room-check/FLOW.md");
    expect(toWorkspaceRelative("/srv/team/client-a/flows/flows/FLOW.md"))
      .toBe("flows/flows/FLOW.md");
    expect(toWorkspaceRelative("D:\\Team\\ClientA\\flows\\room-check\\FLOW.md"))
      .toBe("flows/room-check/FLOW.md");
    expect(toWorkspaceRelative("/srv/team/client-a/trigger-providers/inbox-poller/PROVIDER.md"))
      .toBe("trigger-providers/inbox-poller/PROVIDER.md");

    // Explicit workspaceRoot wins over path-cutting, including roots outside workspaces/.
    expect(toWorkspaceRelative("/srv/team/client-a/flows/room-check/FLOW.md", "/srv/team/client-a"))
      .toBe("flows/room-check/FLOW.md");
    expect(toWorkspaceRelative("/srv/team/client-a/custom-workflows/room-check.md", "/srv/team/client-a"))
      .toBe("custom-workflows/room-check.md");
    expect(toWorkspaceRelative("c:\\Team\\Ops\\flows\\room-check\\FLOW.md", "C:\\Team\\Ops\\"))
      .toBe("flows/room-check/FLOW.md");
    expect(toWorkspaceRelative(`/home/u/workspaces/projects/${projectUuid}/notes.md`, "/home/u/workspaces/projects"))
      .toBe(`${projectUuid}/notes.md`);

    // Links for project workspace flows (POSIX and Windows), a workspace named projects, and explicit root.
    expect(flowFolderHref("ws-proj", projectFlow)).toBe("/workspaces/ws-proj?path=flows%2Froom-check");
    expect(flowFolderHref("ws-proj", winProjectFlow)).toBe("/workspaces/ws-proj?path=flows%2Froom-check");
    expect(flowFolderHref("ws-projects", projectsNamedWsFlow)).toBe("/workspaces/ws-projects?path=flows%2Fdaily-report");
    expect(flowFolderHref("ws-custom", "/srv/team/client-a/flows/room-check/FLOW.md", "/srv/team/client-a"))
      .toBe("/workspaces/ws-custom?path=flows%2Froom-check");

    const projectEditor = flowEditorHref({ workspaceId: "ws-proj", name: "Room check", path: projectFlow });
    expect(projectEditor).toMatch(/^\/chat\/agent\/main\/aa\/flow-edit-ws-proj-flows-room-check-flow-md\?/);
    expect(new URL(projectEditor, "https://x").searchParams.get("flowEdit")).toBe("flows/room-check/FLOW.md");

    const winEditor = flowEditorHref({ workspaceId: "ws-proj", name: "Room check", path: winProjectFlow });
    expect(winEditor).toBe(projectEditor);

    const namedProjectsEditor = flowEditorHref({ workspaceId: "ws-projects", name: "Daily report", path: projectsNamedWsFlow });
    expect(new URL(namedProjectsEditor, "https://x").searchParams.get("flowEdit")).toBe("flows/daily-report/FLOW.md");

    const customRootEditor = flowEditorHref(
      { workspaceId: "ws-custom", name: "Room check", path: "/srv/team/client-a/flows/room-check/FLOW.md" },
      { workspaceRoot: "/srv/team/client-a" },
    );
    expect(new URL(customRootEditor, "https://x").searchParams.get("flowEdit")).toBe("flows/room-check/FLOW.md");
  });

  it("links an event trigger to its provider", () => {
    expect(triggerProviderLink({ declaration: { providerName: "support-inbox" } }, "ws-a", false)?.href)
      .toBe("/manage/flows/providers?ws=ws-a&provider=support-inbox");
    expect(triggerProviderLink({ declaration: { eventType: "email.received" } }, "ws-a", true)?.href)
      .toBe("/manage/flows/providers?ws=ws-a&provider=email.received&scope=all");
    expect(triggerProviderLink({ declaration: { schedule: "* * * * *" } }, "ws-a", false)).toBeNull();
  });
});

describe("time words", () => {
  it("reads past and future", () => {
    const now = Date.parse("2026-10-13T12:00:00Z");
    expect(relativeTime(now - 30_000, now)).toBe("just now");
    expect(relativeTime(now - 5 * 60_000, now)).toBe("5m ago");
    expect(relativeTime(now + 3 * 3_600_000, now)).toBe("in 3h");
    expect(relativeTime(now - 2 * 86_400_000, now)).toBe("2d ago");
    expect(relativeTime(null, now)).toBe("");
  });
});
