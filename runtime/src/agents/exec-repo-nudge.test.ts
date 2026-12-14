import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HARNESS_NUDGE_SOURCE } from "../acp/harness-nudge/deliver.js";
import { formatR2NudgeText, R2_MAX_PER_JOB } from "../acp/harness-nudge/rules.js";
import { buildSystemEntryMessage } from "../sessions/system-entry.js";
import { notifyNativeExecRepoCompaction, resetNativeExecRepoNudgeStateForTests } from "./exec-repo-nudge-state.js";
import {
  createNativeExecRepoNudgeHook,
  isContextSearchReachable,
  isEligibleForNativeExecRepoNudge,
  type NativeExecRepoNudgeDeps,
  type NativeExecRepoNudgeHookParams,
} from "./exec-repo-nudge.js";
import { toToolDefinitions } from "./pi-tool-definition-adapter.js";
import { TOOL_REFUSAL_RESULT_FIELD } from "./tools/tool-refusal.js";

const WORKER_A2A_KEY = "agent:dev-worker:subagent:a2a-11111111-1111-4111-8111-111111111111";
const WORKER_SUBAGENT_KEY = "agent:dev-worker:subagent:22222222-2222-4222-8222-222222222222";
const SESSION_ID = "session-r2-native-1";

function okResult(text = "ok", details: Record<string, unknown> = {}): AgentToolResult<unknown> {
  return { content: [{ type: "text", text }], details };
}

function makeHook(
  overrides: Partial<NativeExecRepoNudgeHookParams> = {},
  depsOverrides: Partial<NativeExecRepoNudgeDeps> = {},
) {
  const steers: Array<{
    sessionId: string;
    input: Parameters<NonNullable<NativeExecRepoNudgeDeps["steer"]>>[1];
    opts: Parameters<NonNullable<NativeExecRepoNudgeDeps["steer"]>>[2];
  }> = [];
  const readSearchedRepos = vi.fn<() => readonly string[]>(() => []);
  const readConnectedRepos = vi.fn<() => readonly string[] | Promise<readonly string[]>>(() => [
    "acme/widget",
    "acme/billing",
    "1p-dev/arc",
  ]);
  const steer = vi.fn<NonNullable<NativeExecRepoNudgeDeps["steer"]>>((sessionId, input, opts) => {
    steers.push({ sessionId, input, opts });
    return true;
  });
  const hook = createNativeExecRepoNudgeHook({
    agentId: "dev-worker",
    sessionKey: WORKER_A2A_KEY,
    sessionId: SESSION_ID,
    sandboxed: false,
    agentProfile: "coding",
    isOpenPublicSession: false,
    contextSearchReachable: true,
    engramPromptBuild: false,
    ...overrides,
    deps: {
      readSearchedRepos,
      readConnectedRepos,
      steer,
      ...depsOverrides,
    },
  });
  return { hook, steers, readSearchedRepos, readConnectedRepos, steer };
}

afterEach(() => {
  resetNativeExecRepoNudgeStateForTests();
});

describe("isEligibleForNativeExecRepoNudge (scope gate)", () => {
  const base = {
    sessionKey: WORKER_A2A_KEY,
    sandboxed: false,
    agentProfile: "coding" as const,
    isOpenPublicSession: false,
    contextSearchReachable: true,
    engramPromptBuild: false,
  };

  it("admits subagent/a2a and teammate-started worker sessions", () => {
    expect(isEligibleForNativeExecRepoNudge(base)).toBe(true);
    expect(isEligibleForNativeExecRepoNudge({ ...base, sessionKey: WORKER_SUBAGENT_KEY })).toBe(true);
    expect(
      isEligibleForNativeExecRepoNudge({
        ...base,
        sessionKey: "agent:dev-worker:team-task-1",
        spawnedBy: "agent:lead:subagent:a2a-lead",
      }),
    ).toBe(true);
  });

  it("skips operator's own chats (main, dashboard, channel)", () => {
    for (const operatorKey of [
      "agent:main:main",
      "agent:main:dashboard:99999999-1111-4111-8111-111111111111",
      "agent:main:telegram:direct:12345",
      "agent:assistant:main",
    ]) {
      expect(isEligibleForNativeExecRepoNudge({ ...base, sessionKey: operatorKey }), operatorKey).toBe(false);
    }
  });

  it("skips sandboxed agents", () => {
    expect(isEligibleForNativeExecRepoNudge({ ...base, sandboxed: true })).toBe(false);
  });

  it("skips public profile agents and open public-link sessions", () => {
    expect(isEligibleForNativeExecRepoNudge({ ...base, agentProfile: "public" })).toBe(false);
    expect(isEligibleForNativeExecRepoNudge({ ...base, isOpenPublicSession: true })).toBe(false);
  });

  it("skips ACP harness, external A2A, cron, flowdown, passthrough, engram, and sessions without context_search", () => {
    expect(isEligibleForNativeExecRepoNudge({ ...base, sessionKey: "agent:coder:acp:abc" })).toBe(false);
    // Include spawnedBy so this case specifically exercises the external A2A key exclusion (`isA2aSessionKeyShape`).
    expect(
      isEligibleForNativeExecRepoNudge({
        ...base,
        sessionKey: "agent:main:a2a:peer-digest",
        spawnedBy: "agent:lead:subagent:a2a-lead",
      }),
    ).toBe(false);
    expect(
      isEligibleForNativeExecRepoNudge({
        ...base,
        sessionKey: "agent:main:cron:nightly:run:123",
        spawnedBy: "agent:main:main",
      }),
    ).toBe(false);
    expect(
      isEligibleForNativeExecRepoNudge({
        ...base,
        sessionKey: "agent:main:flowdown:run-1",
        spawnedBy: "agent:main:main",
      }),
    ).toBe(false);
    expect(isEligibleForNativeExecRepoNudge({ ...base, contextSearchReachable: false })).toBe(false);
    expect(isEligibleForNativeExecRepoNudge({ ...base, engramPromptBuild: true })).toBe(false);
  });

  it("fails closed when profile or open-turn resolver throws", () => {
    const profileThrow = createNativeExecRepoNudgeHook({
      agentId: "dev-worker",
      sessionKey: WORKER_A2A_KEY,
      sessionId: SESSION_ID,
      sandboxed: false,
      contextSearchReachable: true,
      deps: {
        resolveProfile: () => {
          throw new Error("db unavailable");
        },
      },
    });
    expect(profileThrow).toBeUndefined();

    const openThrow = createNativeExecRepoNudgeHook({
      agentId: "dev-worker",
      sessionKey: WORKER_A2A_KEY,
      sessionId: SESSION_ID,
      sandboxed: false,
      agentProfile: "coding",
      contextSearchReachable: true,
      deps: {
        resolveOpenTurn: () => {
          throw new Error("db unavailable");
        },
      },
    });
    expect(openThrow).toBeUndefined();
  });

  it("skips operator chats without calling profile or open-turn resolvers", () => {
    const resolveProfile = vi.fn(() => "coding" as const);
    const resolveOpenTurn = vi.fn(() => null);
    const hook = createNativeExecRepoNudgeHook({
      agentId: "main",
      sessionKey: "agent:main:main",
      sessionId: SESSION_ID,
      sandboxed: false,
      contextSearchReachable: true,
      deps: { resolveProfile, resolveOpenTurn },
    });
    expect(hook).toBeUndefined();
    expect(resolveProfile).not.toHaveBeenCalled();
    expect(resolveOpenTurn).not.toHaveBeenCalled();
  });
});

describe("createNativeExecRepoNudgeHook (R2 behaviour, cost, compaction, fail-open)", () => {
  it("steers exact R2 text with canonical owner/name once per unsearched repo on code reads", async () => {
    const { hook, steers } = makeHook();
    expect(hook).toBeDefined();

    await hook!.onToolExecuted({
      toolName: "exec",
      toolCallId: "c1",
      params: { command: "cd ~/repos/widget && cat src/index.ts" },
      result: okResult("export const x = 1;"),
      isError: false,
    });

    expect(steers).toHaveLength(1);
    expect(steers[0]?.sessionId).toBe(SESSION_ID);
    expect(steers[0]?.input).toMatchObject({
      type: "system-notice",
      text: formatR2NudgeText("acme/widget"),
      data: { source: HARNESS_NUDGE_SOURCE, rule: "R2", repo: "acme/widget" },
    });
    expect(steers[0]?.input.text).toBe(
      "You're working in acme/widget but haven't searched its memory in this context. Search it first: context_search with repos: [\"acme/widget\"].",
    );

    // Repeating a read in the same repo does not repeat the nudge.
    await hook!.onToolExecuted({
      toolName: "exec",
      toolCallId: "c2",
      params: { command: "rg -n foo", workdir: "~/repos/widget" },
      result: okResult("src/index.ts:1:foo"),
      isError: false,
    });
    expect(steers).toHaveLength(1);

    // A second distinct repo (PC clone root) gets its own R2 nudge once.
    const pcCloneReadCommand = "cat ~/workspace/runtime/src/index.ts"; // identity-scan-ok: synthetic clone-root parser fixture
    await hook!.onToolExecuted({
      toolName: "exec",
      toolCallId: "c3",
      params: { command: pcCloneReadCommand },
      result: okResult("code"),
      isError: false,
    });
    expect(steers).toHaveLength(2);
    expect(steers[1]?.input.text).toBe(formatR2NudgeText("1p-dev/arc"));
  });

  it("returns before any I/O on non-repo commands and metadata-only git commands", async () => {
    const { hook, steers, readSearchedRepos, readConnectedRepos } = makeHook();

    for (const cmd of [
      { command: "echo hello" },
      { command: "ls -la" },
      { command: "cd ~/repos/widget && git fetch" },
      { command: "cd ~/repos/widget && git status | head -n 20" },
      { command: "git status", workdir: "~/repos/widget" },
      { command: "cd ~/repos/ops-arc && cat tasks/T-1.md" },
    ]) {
      await hook!.onToolExecuted({
        toolName: "exec",
        toolCallId: `meta-${cmd.command}`,
        params: cmd,
        result: okResult(),
        isError: false,
      });
    }

    expect(steers).toHaveLength(0);
    expect(readSearchedRepos).not.toHaveBeenCalled();
    expect(readConnectedRepos).not.toHaveBeenCalled();
  });

  it("stays silent after context_search for that repo, but ignores non-search actions", async () => {
    const { hook, steers } = makeHook();

    // Non-search actions do not count as searching the repo.
    await hook!.onToolExecuted({
      toolName: "context_search",
      toolCallId: "cs0",
      params: { action: "named_sources" },
      result: okResult(),
      isError: false,
    });
    await hook!.onToolExecuted({
      toolName: "context_search",
      toolCallId: "cs1",
      params: { action: "sources" },
      result: okResult(),
      isError: false,
    });

    // Real search for acme/billing suppresses R2 for billing.
    await hook!.onToolExecuted({
      toolName: "context_search",
      toolCallId: "cs2",
      params: { query: "invoice flow", repos: ["acme/billing"] },
      result: okResult(),
      isError: false,
    });

    await hook!.onToolExecuted({
      toolName: "exec",
      toolCallId: "e1",
      params: { command: "cd ~/repos/billing && rg Invoice" },
      result: okResult(),
      isError: false,
    });
    expect(steers).toHaveLength(0);

    // Unsearched repo still gets nudged.
    await hook!.onToolExecuted({
      toolName: "exec",
      toolCallId: "e2",
      params: { command: "cd ~/repos/widget && rg Button" },
      result: okResult(),
      isError: false,
    });
    expect(steers).toHaveLength(1);
    expect(steers[0]?.input.text).toBe(formatR2NudgeText("acme/widget"));
  });

  it("re-arms R2 after compaction and does not let pre-compaction #1265 searchedRepos suppress it", async () => {
    const { hook, steers } = makeHook(
      {},
      {
        readSearchedRepos: () => ["acme/widget"],
      },
    );

    // Generation 0: #1265 searchedRepos covers widget.
    await hook!.onToolExecuted({
      toolName: "exec",
      toolCallId: "e1",
      params: { command: "cd ~/repos/widget && cat src/index.ts" },
      result: okResult(),
      isError: false,
    });
    expect(steers).toHaveLength(0);

    // Compaction bumps generation: pre-compaction #1265 searchedRepos must NOT suppress R2,
    // while knownRepos still resolves bare `widget` -> `acme/widget`.
    notifyNativeExecRepoCompaction(WORKER_A2A_KEY);

    await hook!.onToolExecuted({
      toolName: "exec",
      toolCallId: "e2",
      params: { command: "cd ~/repos/widget && cat src/index.ts" },
      result: okResult(),
      isError: false,
    });
    expect(steers).toHaveLength(1);
    expect(steers[0]?.input.text).toBe(formatR2NudgeText("acme/widget"));
  });

  it("hydrates current generation from transcript branch after a cold restart", async () => {
    const branchWithPostCompactionNudge = [
      {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "old-cs", name: "context_search", arguments: { repos: ["acme/billing"] } }],
        },
      },
      { type: "compaction", id: "cmp-1" },
      {
        type: "message",
        message: buildSystemEntryMessage({
          type: "system-notice",
          text: formatR2NudgeText("acme/widget"),
          data: { source: HARNESS_NUDGE_SOURCE, rule: "R2", repo: "acme/widget" },
        }),
      },
    ];

    const { hook, steers } = makeHook(
      { getBranchEntries: () => branchWithPostCompactionNudge },
      { readSearchedRepos: () => ["acme/billing"] },
    );

    // Already nudged for acme/widget after compaction -> no repeat after restart.
    await hook!.onToolExecuted({
      toolName: "exec",
      toolCallId: "e1",
      params: { command: "cd ~/repos/widget && cat src/a.ts" },
      result: okResult(),
      isError: false,
    });
    expect(steers).toHaveLength(0);

    // acme/billing was searched only BEFORE compaction -> MUST fire after restart.
    await hook!.onToolExecuted({
      toolName: "exec",
      toolCallId: "e2",
      params: { command: "cd ~/repos/billing && cat src/b.ts" },
      result: okResult(),
      isError: false,
    });
    expect(steers).toHaveLength(1);
    expect(steers[0]?.input.text).toBe(formatR2NudgeText("acme/billing"));
  });

  it("skips approval-pending and refused exec results and rolls back nudged state if steer is lost", async () => {
    const { hook, steers } = makeHook();

    await hook!.onToolExecuted({
      toolName: "exec",
      toolCallId: "pending-1",
      params: { command: "cd ~/repos/widget && cat src/a.ts" },
      result: okResult("waiting", { status: "approval-pending" }),
      isError: false,
    });
    await hook!.onToolExecuted({
      toolName: "exec",
      toolCallId: "refused-1",
      params: { command: "cd ~/repos/widget && cat src/a.ts" },
      result: okResult("refused", { [TOOL_REFUSAL_RESULT_FIELD]: true }),
      isError: true,
    });
    expect(steers).toHaveLength(0);

    // Real execution nudges, then run aborts before drain -> onLost rolls back so next attempt can nudge.
    await hook!.onToolExecuted({
      toolName: "exec",
      toolCallId: "real-1",
      params: { command: "cd ~/repos/widget && cat src/a.ts" },
      result: okResult("contents"),
      isError: false,
    });
    expect(steers).toHaveLength(1);
    await steers[0]?.opts?.onLost?.("aborted");

    await hook!.onToolExecuted({
      toolName: "exec",
      toolCallId: "real-2",
      params: { command: "cd ~/repos/widget && cat src/a.ts" },
      result: okResult("contents"),
      isError: false,
    });
    expect(steers).toHaveLength(2);
  });

  it("caps R2 nudges per turn at R2_MAX_PER_JOB", async () => {
    const { hook, steers } = makeHook({}, { readConnectedRepos: () => [] });
    for (let i = 0; i < R2_MAX_PER_JOB + 2; i += 1) {
      await hook!.onToolExecuted({
        toolName: "exec",
        toolCallId: `e-${i}`,
        params: { command: `cd ~/repos/repo-${i} && cat src/a.ts` },
        result: okResult(),
        isError: false,
      });
    }
    expect(steers).toHaveLength(R2_MAX_PER_JOB);
  });

  it("bounds slow connected-repo lookup and falls back cleanly without delaying exec", async () => {
    const { hook, steers } = makeHook(
      {},
      {
        timeoutMs: 25,
        readConnectedRepos: () => new Promise<readonly string[]>(() => {}),
      },
    );

    const startedAt = Date.now();
    await hook!.onToolExecuted({
      toolName: "exec",
      toolCallId: "slow-1",
      params: { command: "cd ~/repos/widget && cat src/a.ts" },
      result: okResult("data"),
      isError: false,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(500);
    // Falls back to bare repo name when connected-repos lookup times out.
    expect(steers).toHaveLength(1);
    expect(steers[0]?.input.text).toBe(formatR2NudgeText("widget"));
  });

  it("leaves the exec tool result unchanged when onToolExecuted throws in toToolDefinitions", async () => {
    const expected = okResult("EXEC_STDOUT_UNCHANGED", { status: "completed", exitCode: 0 });
    const execStub = {
      name: "exec",
      label: "exec",
      description: "stub exec",
      parameters: undefined,
      execute: vi.fn(async () => expected),
    };
    const [def] = toToolDefinitions([execStub as never], {
      onToolExecuted: async () => {
        throw new Error("boom from hook");
      },
    });
    const actual = await def.execute(
      "call-1",
      { command: "cd ~/repos/widget && cat src/a.ts" },
      undefined,
      undefined,
      undefined as never,
    );
    expect(actual).toEqual(expected);
  });
});

describe("attempt.ts wiring guard and contextSearchReachable helper", () => {
  it("resolves context_search reachability from allowed and loadable tool sets", () => {
    expect(isContextSearchReachable(new Set(["exec", "context_search"]), new Set())).toBe(true);
    expect(isContextSearchReachable(new Set(["exec", "tools_load"]), new Set(["context_search"]))).toBe(true);
    expect(isContextSearchReachable(new Set(["exec"]), new Set(["context_search"]))).toBe(false);
    expect(isContextSearchReachable(new Set(["exec", "tools_load"]), new Set(["other"]))).toBe(false);
  });

  it("wires createNativeExecRepoNudgeHook into every splitSdkTools call in attempt.ts", () => {
    const attemptPath = path.resolve(import.meta.dirname, "pi-embedded-runner/run/attempt.ts");
    const source = fs.readFileSync(attemptPath, "utf8");

    expect(source).toContain(
      "const contextSearchReachable = isContextSearchReachable(allowedToolNames, loadableToolNames);",
    );
    expect(source).toMatch(
      /const nativeExecRepoNudge = createNativeExecRepoNudgeHook\(\{[\s\S]*?spawnedBy: params\.spawnedBy \?\? undefined,[\s\S]*?sandboxed: Boolean\(sandbox\?\.enabled\),[\s\S]*?contextSearchReachable,[\s\S]*?engramPromptBuild: Boolean\(engramPromptBuild\),[\s\S]*?getBranchEntries:/,
    );

    const splitCalls = source.match(/\bsplitSdkTools\(\{/g) ?? [];
    const wiredHooks = source.match(/\bonToolExecuted:\s*nativeExecRepoNudge\?\.onToolExecuted\b/g) ?? [];
    expect(splitCalls.length).toBeGreaterThanOrEqual(3);
    expect(wiredHooks.length).toBe(splitCalls.length);
  });
});
