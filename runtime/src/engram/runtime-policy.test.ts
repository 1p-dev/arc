import { describe, expect, it, vi } from "vitest";
import {
  assertEngramEmbeddedRuntime,
  clampEngramTools,
  ensureRuntimePluginsLoadedForAgent,
  ENGRAM_COMPLETION_TOOL_NAME,
  ENGRAM_EMBEDDED_RUNTIME_REQUIRED_ERROR,
  ENGRAM_NATIVE_TOOL_NAMES,
  ENGRAM_TOOL_SURFACE_UNAVAILABLE_ERROR,
  isAdmittedEngramNativeToolTurn,
  resolveGenericPluginHookRunner,
  resolveSystemEntryToolDisable,
  shouldAppendMidTurnPrompt,
} from "./runtime-policy.js";

type TestTool = { name: string; source: "native" | "bundle" };

describe("Engram runtime policy", () => {
  it("retains tools only for admitted Engram run and health system entries", () => {
    const admission = {};

    for (const input of [
      { inputType: "engram-session-context", inputDataKind: undefined },
      { inputType: "system-notice", inputDataKind: "engram-health-check" },
      { inputType: "system-notice", inputDataKind: "engram-completion-nudge" },
    ] as const) {
      expect(
        isAdmittedEngramNativeToolTurn({
          agentId: "engram",
          lane: "engram",
          ...input,
          admission,
        }),
        input.inputType,
      ).toBe(true);
    }
    for (const change of [
      { agentId: "main" },
      { lane: "main" },
      { inputType: "mode-change" },
      { inputDataKind: "unrelated-notice" },
      { admission: undefined },
    ] as const) {
      expect(
        isAdmittedEngramNativeToolTurn({
          agentId: "engram",
          lane: "engram",
          inputType: "system-notice",
          inputDataKind: "engram-health-check",
          admission,
          ...change,
        }),
      ).toBe(false);
    }
  });

  it("keeps passive system turns tool-disabled and admitted Engram turns available", () => {
    const admittedHealthTurn = {
      agentId: "engram",
      lane: "engram",
      inputType: "system-notice",
      inputDataKind: "engram-health-check",
      admission: {},
    } as const;

    expect(resolveSystemEntryToolDisable(admittedHealthTurn)).toBeUndefined();
    expect(
      resolveSystemEntryToolDisable({
        ...admittedHealthTurn,
        inputDataKind: "unrelated-notice",
      }),
    ).toBe(true);
    expect(
      resolveSystemEntryToolDisable({
        agentId: "engram",
        lane: "engram",
        inputType: "system-notice",
        inputDataKind: "engram-health-check",
        admission: undefined,
      }),
    ).toBe(true);
    expect(
      resolveSystemEntryToolDisable({
        ...admittedHealthTurn,
        agentId: "main",
      }),
    ).toBe(true);
  });

  it("keeps ordinary role-scoped tools for trusted work-bearing callbacks", () => {
    for (const inputType of [
      "audio-transcript-ready",
      "timer-callback",
      "browser-handback",
      "browser-control-request",
      "connection-status",
      "connection-setup",
      "job-completion",
      "job-cancelled",
      // A backup or import started by this chat ended: the turn reports it and
      // carries on with the next backup/import step.
      "backup-job",
      // A Memory Space's copy ended or was cut off: the turn reports it and
      // offers to pick it up or to use the new space in more projects.
      "memory-copy",
      "exec-event",
      // The only exec-approval entry that STARTS a turn is the followup an
      // approved command's completion delivers, and it resumes the chat that
      // asked. Tool-free, the agent could only narrate: on tenant-1a2b3c4e
      // (0.3.193, 21:52:36.807Z) a scheduled cron run parked on an approval,
      // was granted allow-once, and its resumed turn had all twelve of its
      // role tools stripped, so the second half of its task was never
      // attempted. Same contract as `exec-event` beside it and
      // `vault-approval` below.
      "exec-approval",
      // The operator answered a permission request: the agent carries on with
      // the access it now has, or without it, and needs its tools either way.
      "permission-request",
      // The operator answered a question this chat asked, maybe long after the
      // ask's own wait ended: the turn finishes the work the answer was for.
      "operator-request",
      "notification-event",
      "place-event",
      "cli-watchdog",
      "acp-progress",
      "tool-call-recovery",
      // The operator pressed Clean up storage: a tool-free turn here would be
      // an agent that can only apologise. Engram still gets no exception.
      "storage-cleanup-requested",
      // A run ended with waits nothing will wake: the session names them or closes
      // the task, and a manager nudges the session below; both write with tools.
      "open-wait",
      // A worker session crossed its job-count or size threshold; its lead keeps tools to act.
      "worker-overload",
      // A named wait's subject ended or arrived: the session carries on with the
      // work that waited for it. Engram still gets no exception.
      "wait-ended",
      // The operator's request on a Fast voice call, passed on with ask_agent:
      // the turn is the agent doing it. Engram still gets no exception.
      "voice-request",
    ] as const) {
      expect(
        resolveSystemEntryToolDisable({
          agentId: "main",
          lane: undefined,
          inputType,
          inputDataKind: undefined,
          admission: undefined,
        }),
        inputType,
      ).toBeUndefined();
      expect(
        resolveSystemEntryToolDisable({
          agentId: "engram",
          lane: "engram",
          inputType,
          inputDataKind: undefined,
          admission: undefined,
        }),
        `Engram ${inputType}`,
      ).toBe(true);
    }
  });

  // Load-bearing. A cancelled job's coordinator is interrupted with
  // `job-cancelled-stop`, and the whole point is that it CANNOT keep acting on
  // the job: on mai (2026-08-16) a coordinator that still had tools called
  // task_add 2.5s after the cancel, which reactivated the job it had just been
  // told was cancelled and left an active job over a cancelled board. Adding
  // this type to ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES reopens that.
  it("keeps the cancelled-job coordinator stop tool-free for every agent", () => {
    expect(
      resolveSystemEntryToolDisable({
        agentId: "main",
        lane: undefined,
        inputType: "job-cancelled-stop",
        inputDataKind: undefined,
        admission: undefined,
      }),
    ).toBe(true);
    expect(
      resolveSystemEntryToolDisable({
        agentId: "coordinator",
        lane: undefined,
        inputType: "job-cancelled-stop",
        inputDataKind: undefined,
        admission: undefined,
      }),
    ).toBe(true);
    expect(
      resolveSystemEntryToolDisable({
        agentId: "engram",
        lane: "engram",
        inputType: "job-cancelled-stop",
        inputDataKind: undefined,
        admission: undefined,
      }),
    ).toBe(true);
  });

  it("preserves restart recovery while defaulting other typed turns to tool-free", () => {
    expect(
      resolveSystemEntryToolDisable({
        agentId: "main",
        lane: undefined,
        inputType: "gateway-restart",
        inputDataKind: undefined,
        admission: undefined,
      }),
    ).toBeUndefined();
    for (const inputType of [
      "system-notice",
      "mode-change",
      "resource-pressure",
      "compaction-warning",
      "onboarding-kickoff",
    ] as const) {
      expect(
        resolveSystemEntryToolDisable({
          agentId: "main",
          lane: undefined,
          inputType,
          inputDataKind: undefined,
          admission: undefined,
        }),
        inputType,
      ).toBe(true);
      expect(
        resolveSystemEntryToolDisable({
          agentId: "engram",
          lane: "engram",
          inputType,
          inputDataKind: undefined,
          admission: undefined,
        }),
        `Engram ${inputType}`,
      ).toBe(true);
    }
  });

  const tools: TestTool[] = [
    ...ENGRAM_NATIVE_TOOL_NAMES.map((name) => ({ name, source: "native" as const })),
    { name: "exec", source: "native" },
    { name: "bundle_search", source: "bundle" },
  ];
  it("clamps Engram to the ordered native allowlist after all tools are assembled", () => {
    const result = clampEngramTools({
      agentId: "engram",
      tools,
      canonicalPromptAvailable: true,
    });

    expect(result.map((tool) => tool.name)).toEqual(ENGRAM_NATIVE_TOOL_NAMES);
    expect(result.map((tool) => tool.name)).toContain("fold_search");
    expect(result.map((tool) => tool.name)).toContain("workspace_inspect");
    expect(result.map((tool) => tool.name)).not.toContain("context_search");
    expect(result.some((tool) => tool.source === "bundle")).toBe(false);
    expect(result.some((tool) => tool.name === "exec")).toBe(false);
  });

  it("falls back to the completion tool only when the canonical prompt is unavailable", () => {
    expect(
      clampEngramTools({
        agentId: "engram",
        tools,
        canonicalPromptAvailable: false,
      }).map((tool) => tool.name),
    ).toEqual([ENGRAM_COMPLETION_TOOL_NAME]);
  });

  it("fails closed when a required native tool is missing", () => {
    expect(() => clampEngramTools({ agentId: "engram", tools: [], canonicalPromptAvailable: false })).toThrow(
      `${ENGRAM_TOOL_SURFACE_UNAVAILABLE_ERROR}:${ENGRAM_COMPLETION_TOOL_NAME}`,
    );
  });

  it("fails closed when a duplicate same-name tool reaches the native surface", () => {
    const native = tools.find((tool) => tool.name === ENGRAM_COMPLETION_TOOL_NAME)!;
    const duplicate = { name: ENGRAM_COMPLETION_TOOL_NAME, source: "bundle" } as const;
    expect(() =>
      clampEngramTools({
        agentId: "engram",
        tools: [native, duplicate],
        canonicalPromptAvailable: false,
      }),
    ).toThrow(`${ENGRAM_TOOL_SURFACE_UNAVAILABLE_ERROR}:duplicate:${ENGRAM_COMPLETION_TOOL_NAME}`);
  });

  it("does not change ordinary agents", () => {
    expect(clampEngramTools({ agentId: "main", tools, canonicalPromptAvailable: false })).toEqual(tools);
  });

  it("excludes generic mid-turn prompt text only for Engram", () => {
    expect(shouldAppendMidTurnPrompt("engram")).toBe(false);
    expect(shouldAppendMidTurnPrompt("main")).toBe(true);
  });

  it("does not even discover generic plugin hooks for Engram", () => {
    const runner = { hasHooks: vi.fn(() => true) };
    const load = vi.fn(() => runner);

    expect(resolveGenericPluginHookRunner({ agentId: "engram", load })).toBeUndefined();
    expect(load).not.toHaveBeenCalled();
    expect(resolveGenericPluginHookRunner({ agentId: "main", load })).toBe(runner);
    expect(load).toHaveBeenCalledOnce();
  });

  it("does not load runtime plugins at any Engram run or compaction boundary", () => {
    for (const surface of ["run", "direct compaction", "queued compaction"]) {
      const load = vi.fn();
      expect(ensureRuntimePluginsLoadedForAgent({ agentId: "engram", load }), surface).toBe(false);
      expect(load, surface).not.toHaveBeenCalled();
    }

    const ordinaryLoad = vi.fn();
    expect(ensureRuntimePluginsLoadedForAgent({ agentId: "main", load: ordinaryLoad })).toBe(true);
    expect(ordinaryLoad).toHaveBeenCalledOnce();
  });

  it("allows only the embedded runtime for Engram without constraining ordinary agents", () => {
    expect(() => assertEngramEmbeddedRuntime({ agentId: "engram", runtime: "embedded" })).not.toThrow();
    expect(() => assertEngramEmbeddedRuntime({ agentId: "engram", runtime: "cli" })).toThrow(
      `${ENGRAM_EMBEDDED_RUNTIME_REQUIRED_ERROR}:cli`,
    );
    expect(() => assertEngramEmbeddedRuntime({ agentId: "engram", runtime: "acp" })).toThrow(
      `${ENGRAM_EMBEDDED_RUNTIME_REQUIRED_ERROR}:acp`,
    );
    expect(() => assertEngramEmbeddedRuntime({ agentId: "main", runtime: "acp" })).not.toThrow();
  });
});
