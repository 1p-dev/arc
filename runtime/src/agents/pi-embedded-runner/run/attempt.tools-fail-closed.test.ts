/**
 * The REAL attempt, with a tools phase that throws: a turn somebody else drives
 * is built with no tool, and the operator's own turn is built as it always was.
 *
 * `turn-tools-filter.test.ts` pins the decision and the jail floor's seven
 * withheld names; this pins that the attempt asks it, and that a bundle's
 * host-side tools, which the attempt appends after every filter, are withheld
 * on the same answer (the public endpoint review, N5 and P1). The run is
 * stopped at `beforeSessionAccess`, after the tools are assembled and before
 * anything is opened.
 *
 * The store, the open link and the hook runner are imported INSIDE the cases:
 * a static import would evaluate their module graph before the harness below
 * registers its mocks, and the attempt would then run on the real modules.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenTestHarness } from "../../../a2a/open/open.test-helpers.js";
import type { ModelCompatConfig } from "../../../config/types.models.js";
import type { InputProvenance } from "../../../sessions/input-provenance.js";
import type { InputSystemEntry } from "../../../sessions/system-entry.js";
import type { SessionOwnerAuthoritySource } from "../../session-owner-authority.js";
import {
  cleanupTempPaths,
  getHoisted,
  loadRunEmbeddedAttempt,
  resetEmbeddedAttemptHarness,
  testModel,
} from "./attempt.spawn-workspace.test-support.js";

const hoisted = getHoisted();

/**
 * The attempt creates its session through this seam, which loads pi's own SDK
 * rather than the package entry the harness mocks; a double here is where the
 * request's tool definitions, the deferred block included, can be read.
 */
const sessionSeam = vi.hoisted(() => ({ createHeadlessAgentSession: vi.fn() }));
vi.mock("../../pi-agent-session.runtime.js", () => ({
  createHeadlessAgentSession: (...args: unknown[]) => sessionSeam.createHeadlessAgentSession(...args),
}));

// No chat here records an origin, scheduled jobs or a last turn of its own (`sessions/session-origin.ts`):
// a turn's origin is its message's. The row is not read: a store that will not
// read makes the turn's origin unreadable, and every turn here would fail closed.
// That includes the last turn a system entry continues, which a row that will not
// read now leaves with no origin (P1, 24 Nov 2026).
vi.mock("../../../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../sessions/session-origin.js")>()),
  readSessionOrigin: () => undefined,
  readSessionScheduledJobs: () => undefined,
  readSessionLastTurnOrigin: () => undefined,
  readSessionLastTurnRecorded: () => false,
  readSessionAgentCreated: () => false,
  readSessionLastTurnScheduledJobs: () => ({}),
}));

async function loadDependencies() {
  const [admission, correlation, returnRoute, openHelpers, visitorIds, contexts, hooks, hookHelpers] =
    await Promise.all([
      import("../../../a2a/conversation/admission.js"),
      import("../../../a2a/conversation/correlation.js"),
      import("../../../a2a/conversation/return-route.js"),
      import("../../../a2a/open/open.test-helpers.js"),
      import("../../../a2a/open/visitor-ids.js"),
      import("../../../a2a/store/contexts.js"),
      import("../../../plugins/hooks.js"),
      import("../../../plugins/hooks.test-helpers.js"),
    ]);
  return {
    ...admission,
    ...correlation,
    ...returnRoute,
    ...openHelpers,
    ...visitorIds,
    ...contexts,
    ...hooks,
    ...hookHelpers,
  };
}
const STOP = "stopped after the tools were assembled";
const BUNDLE_TOOL = "bundle_probe";

const tempPaths: string[] = [];
let harness: OpenTestHarness;

/** The gateway's runner (`catchErrors: true`) with this tools-phase handler. */
async function startWithToolsPhase(handler: () => unknown): Promise<void> {
  resetEmbeddedAttemptHarness();
  const { createHookRunner, createMockPluginRegistry, startOpenTestHarness } = await loadDependencies();
  harness = await startOpenTestHarness({ prefix: "attempt-fail-closed-" });
  const registry = createMockPluginRegistry([{ hookName: "before_prompt_build", handler }]);
  hoisted.getGlobalHookRunnerMock.mockReturnValue(createHookRunner(registry, { catchErrors: true }));
  // An agent out of the jail, with a plugin bundle's host-side tool.
  hoisted.resolveSandboxContextMock.mockResolvedValue(null);
  hoisted.createBundleMcpToolRuntimeMock.mockResolvedValue({
    tools: [{ name: BUNDLE_TOOL }],
    dispose: async () => {},
  } as never);
}

afterEach(async () => {
  harness.dispose();
  await cleanupTempPaths(tempPaths);
});

/** Who sent the turn, as the run's params carry it. */
type Turn = {
  inputProvenance?: InputProvenance;
  /** What a timer, a notice or a job's callback starts its turn with, and no provenance. */
  inputSystemEntry?: InputSystemEntry;
  senderIsOwner?: boolean;
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
};

/** The operator in their own web chat. */
const OPERATOR: Turn = { senderIsOwner: true, ownerAuthoritySource: "connection" };

async function attemptParams(sessionKey: string, turn: Turn) {
  const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-fail-closed-workspace-"));
  const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-fail-closed-agent-"));
  tempPaths.push(workspaceDir, agentDir);
  // The origin the run holds from its start, read from these facts as
  // `runEmbeddedPiAgent` reads them before it runs an attempt (`agents/turn-origin.ts`).
  const { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } = await import("../../turn-origin.js");
  resetRunTurnOriginsForTest();
  holdRunTurnOrigin(
    "run-fail-closed",
    readTurnOrigin({
      sessionKey,
      inputProvenance: turn.inputProvenance,
      inputSystemEntry: turn.inputSystemEntry,
      senderIsOwner: turn.senderIsOwner ?? false,
      ownerAuthoritySource: turn.ownerAuthoritySource,
    }),
  );
  return {
    sessionId: "fail-closed",
    sessionKey,
    sessionFile: path.join(workspaceDir, "fail-closed.jsonl"),
    workspaceDir,
    agentDir,
    config: {},
    prompt: "hello",
    timeoutMs: 10_000,
    runId: "run-fail-closed",
    provider: "openai",
    modelId: "gpt-test",
    model: testModel,
    authStorage: {} as never,
    modelRegistry: {} as never,
    thinkLevel: "off" as const,
    senderIsOwner: turn.senderIsOwner ?? false,
    ...(turn.ownerAuthoritySource ? { ownerAuthoritySource: turn.ownerAuthoritySource } : {}),
    disableMessageTool: true,
    ...(turn.inputProvenance ? { inputProvenance: turn.inputProvenance } : {}),
    ...(turn.inputSystemEntry ? { inputSystemEntry: turn.inputSystemEntry } : {}),
  };
}

/** The tools one turn is built with, stopped before the session is opened. */
async function toolsBuiltFor(sessionKey: string, turn: Turn = {}): Promise<string[]> {
  const runEmbeddedAttempt = await loadRunEmbeddedAttempt();
  await expect(
    runEmbeddedAttempt({
      ...(await attemptParams(sessionKey, turn)),
      beforeSessionAccess: async () => {
        throw new Error(STOP);
      },
    }),
  ).rejects.toThrow(STOP);
  expect(hoisted.collectAllowedToolNamesMock).toHaveBeenCalledTimes(1);
  return hoisted.collectAllowedToolNamesMock.mock.calls[0]?.[0] ?? [];
}

/** A model row that takes a declared deferred universe, as the catalogue marks one. */
const DEFERRED_UNIVERSE_COMPAT: ModelCompatConfig = { supportsDeferredToolUniverse: true };

/**
 * Every tool definition the session is created with, the deferred block
 * included, on a model that takes a deferred universe. Runs to session
 * creation and stops there.
 */
async function declaredToolsFor(sessionKey: string, turn: Turn): Promise<string[]> {
  let declared: string[] | undefined;
  sessionSeam.createHeadlessAgentSession
    .mockReset()
    .mockImplementation(async (options: { customTools?: Array<{ name: string }> }) => {
      declared = (options?.customTools ?? []).map((tool) => tool.name);
      throw new Error(STOP);
    });
  // The transcript the session is opened on is empty, and the provider's auth
  // is configured, so nothing on the way to the session stops the run first.
  Object.assign(hoisted.sessionManager, { getEntries: () => [] });
  const params = await attemptParams(sessionKey, turn);
  await fs.writeFile(params.sessionFile, "", "utf8");
  const runEmbeddedAttempt = await loadRunEmbeddedAttempt();
  await expect(
    runEmbeddedAttempt({
      ...params,
      // PR #868 gated `modelSupportsDeferredToolUniverse` on direct `anthropic-messages`
      // routes (`appliesAnthropicRunToolPlan`), so the deferred-universe fixture must
      // use a direct Anthropic Messages model rather than the default OpenAI `testModel`.
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
      modelRegistry: { modelRuntime: { hasConfiguredAuth: () => true } } as never,
      model: {
        ...testModel,
        api: "anthropic-messages",
        provider: "anthropic",
        id: "claude-sonnet-4-5",
        compat: DEFERRED_UNIVERSE_COMPAT,
      } as unknown as typeof testModel,
    }),
  ).rejects.toThrow(STOP);
  expect(declared).toBeDefined();
  return declared ?? [];
}

describe("runEmbeddedAttempt when the tools phase throws", () => {
  beforeEach(async () => {
    await startWithToolsPhase(() => {
      throw new Error("the tools phase broke");
    });
  });

  it("builds the operator's own chat with every tool, as before (the control)", async () => {
    expect(await toolsBuiltFor("agent:main:main", OPERATOR)).toEqual(["sessions_spawn", BUNDLE_TOOL]);
  });

  it("builds a visitor's turn on a public link with no tool, the bundle's included", async () => {
    const {
      A2A_LOCAL_ONLY_RETURN_ROUTE,
      a2aContextKey,
      a2aHostedSessionKey,
      mintA2aOpenVisitorId,
      openA2aContext,
      openTheLink,
    } = await loadDependencies();
    const link = await openTheLink(harness);
    const peerContextId = mintA2aOpenVisitorId().storedId;
    const visitorChat = a2aHostedSessionKey({
      localAgentId: harness.agentId,
      contextKey: a2aContextKey(link.grantId, peerContextId),
    });
    await openA2aContext({
      grantId: link.grantId,
      role: "server",
      peerContextId,
      localSessionKey: visitorChat,
      localAgentId: harness.agentId,
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });
    expect(await toolsBuiltFor(visitorChat)).toEqual([]);
  });

  it("builds a remote peer's turn with no tool, in whatever chat it lands", async () => {
    expect(
      await toolsBuiltFor("agent:main:main", {
        inputProvenance: { kind: "remote_peer", sourceChannel: "a2a", sourceSessionKey: "peer" },
      }),
    ).toEqual([]);
  });

  it("builds a jailed agent's non-A2A channel turn with no tool when the tools phase throws", async () => {
    expect(
      await toolsBuiltFor(`agent:${harness.agentId}:telegram:direct:42`, {
        inputProvenance: { kind: "external_user", sourceChannel: "telegram" },
        senderIsOwner: false,
        ownerAuthoritySource: "none",
      }),
    ).toEqual([]);
  });

  it("builds an unjailed agent's outside channel turn with no tool when the tools phase throws", async () => {
    expect(
      await toolsBuiltFor("agent:main:telegram:direct:42", {
        inputProvenance: { kind: "external_user", sourceChannel: "telegram" },
        senderIsOwner: false,
        ownerAuthoritySource: "none",
      }),
    ).toEqual([]);
  });
});

describe("runEmbeddedAttempt when jail status is unknown", () => {
  /**
   * The registry cannot be read and its last good read does not name the agent: a corrupt 1p.json in the test
   * state dir, with no good read before it, so readAgentJailStatus("unknown-agent") answers "unknown". The tools
   * phase answers such a run as `tools-phase.ts` does (on main since 20 Oct): the unreadable-jail sentinel, no tool.
   */
  async function withUnknownJail(run: () => Promise<void>): Promise<void> {
    const { JAIL_STATUS_UNREADABLE_ALLOW } = await import("../../tools/policy/turn-allow-list.js");
    await startWithToolsPhase(((event: { phase?: string }) =>
      event?.phase === "tools" ? { tools: { allow: [...JAIL_STATUS_UNREADABLE_ALLOW] } } : undefined) as () => unknown);
    hoisted.createBundleMcpToolRuntimeMock.mockResolvedValue({
      tools: [{ name: BUNDLE_TOOL }],
      residentToolNames: new Set([BUNDLE_TOOL]),
      dispose: async () => {},
    } as never);
    const { resolvePlayerOneConfigPath } = await import("../../../canon/paths.js");
    const { invalidateAgentLocalResourcePrincipalCache, readAgentJailStatus } =
      await import("../../policy/local-resource-principal.js");
    await fs.writeFile(resolvePlayerOneConfigPath(), "{invalid json", "utf8");
    invalidateAgentLocalResourcePrincipalCache();
    try {
      expect(readAgentJailStatus("unknown-agent")).toBe("unknown");
      await run();
    } finally {
      invalidateAgentLocalResourcePrincipalCache();
    }
  }

  it("keeps the operator's own turn's host bundle tools, as main does, and logs a warning", async () => {
    await withUnknownJail(async () => {
      const { log } = await import("../logger.js");
      const warn = vi.spyOn(log, "warn");
      try {
        await toolsBuiltFor("agent:unknown-agent:main", OPERATOR);
        expect(hoisted.createBundleMcpToolRuntimeMock).toHaveBeenCalledTimes(1);
        expect(hoisted.createBundleLspToolRuntimeMock).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
          expect.stringMatching(
            /^jail status unknown .*keeping tools for the operator's own turn\. agent=unknown-agent run=run-fail-closed$/,
          ),
        );
      } finally {
        warn.mockRestore();
      }
    });
  });

  it("withholds every tool, host bundles included, from a turn that is not the operator's own", async () => {
    await withUnknownJail(async () => {
      expect(
        await toolsBuiltFor("agent:unknown-agent:telegram:direct:42", {
          inputProvenance: { kind: "external_user", sourceChannel: "telegram" },
          senderIsOwner: false,
          ownerAuthoritySource: "none",
        }),
      ).toEqual([]);
      expect(hoisted.createBundleMcpToolRuntimeMock).not.toHaveBeenCalled();
      expect(hoisted.createBundleLspToolRuntimeMock).not.toHaveBeenCalled();
    });
  });

  it("withholds host bundles from an inside turn without the owner flag", async () => {
    await withUnknownJail(async () => {
      expect(await toolsBuiltFor("agent:unknown-agent:main", { senderIsOwner: false })).toEqual([]);
      expect(hoisted.createBundleMcpToolRuntimeMock).not.toHaveBeenCalled();
    });
  });
});

/**
 * The REAL attempt, with a tools phase that hands over inputs the decider
 * answers with no tool: the policy read found nothing for the agent, the
 * shape a stale or unreadable config gives (mai, 2026-11-10). That answer used
 * to build the turn with every tool, nothing deferred. Now who sent the turn
 * decides, by the rule pins uses: a turn an outsider sent gets no tool, the
 * bundle's included, and no deferred universe; a turn from inside the
 * installation with an ordinary agent gets the lean kernel.
 *
 * A public link is not here: the real tools phase marks its turns `openTurn`,
 * and the decider answers those with a list of their own, never an empty one
 * (`resolveOpenTurnAllowList`). A jailed agent is not here either: the decider
 * never answers it with an empty list (`clampToJailCeiling`). The filter's
 * answer for both is pinned in turn-tools-filter.test.ts.
 */
describe("runEmbeddedAttempt when the decider answers with no tool", () => {
  /** Inputs whose decision is empty: a kernel, and a policy read that found no agent. */
  const EMPTY_POLICY_READ = {
    agentId: "main",
    isSandbox: false,
    effective: { forceLoaded: ["context_search", "tools_load", "skills_load"], hinted: [] },
    allowlist: [],
    toolPolicy: { deny: ["*"] },
    loadedTools: ["sessions_spawn"],
    registryToolNames: ["sessions_spawn", "context_search", "tools_load", "skills_load"],
    modeForcedTools: [],
  };
  /**
   * Inputs whose kernel is empty while the deferred universe is not: a stored
   * kernel the policy no longer grants, and a policy that still grants a tool
   * the harness builds (the review of 5e565e5640, F1).
   */
  const STALE_KERNEL = {
    agentId: "main",
    isSandbox: false,
    effective: { forceLoaded: ["dropped_tool"], hinted: [] },
    allowlist: ["sessions_spawn"],
    toolPolicy: { alsoAllow: ["sessions_spawn"] },
    loadedTools: [],
    registryToolNames: ["dropped_tool", "sessions_spawn"],
    modeForcedTools: [],
  };
  let handedInputs: Record<string, unknown> = EMPTY_POLICY_READ;

  beforeEach(async () => {
    handedInputs = EMPTY_POLICY_READ;
    await startWithToolsPhase(((event: { phase?: string }) =>
      event?.phase === "tools" ? { toolVisibilityInputs: handedInputs } : undefined) as () => unknown);
    // A resident bundle tool rides every filtered turn after the allow list and
    // is withheld only on a turn that failed closed, so it tells the kernel
    // answer from the no-tool one.
    hoisted.createBundleMcpToolRuntimeMock.mockResolvedValue({
      tools: [{ name: BUNDLE_TOOL }],
      residentToolNames: new Set([BUNDLE_TOOL]),
      dispose: async () => {},
    } as never);
  });

  it("builds the operator's own chat with an ordinary agent on the kernel, not with every tool", async () => {
    // Nothing the harness builds is in the kernel, so the filter leaves none of
    // it; the resident bundle tool is appended after the filter, as on any
    // filtered turn. The old answer was ["sessions_spawn", BUNDLE_TOOL].
    expect(await toolsBuiltFor("agent:main:main", OPERATOR)).toEqual([BUNDLE_TOOL]);
  });

  it("builds a teammate session's turn on the kernel too: it came from inside", async () => {
    expect(
      await toolsBuiltFor("agent:main:main", {
        inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:lead:main", origin: "operator" },
      }),
    ).toEqual([BUNDLE_TOOL]);
  });

  it("builds a teammate's message that carries no origin with no tool", async () => {
    expect(
      await toolsBuiltFor("agent:main:main", {
        inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:lead:main" },
      }),
    ).toEqual([]);
  });

  it("builds a timer's turn on the kernel too: a system entry with no provenance is the installation's own", async () => {
    expect(
      await toolsBuiltFor("agent:main:main", {
        inputSystemEntry: { type: "system-notice", text: "the timer fired", idempotencyKey: "timer-1" },
      }),
    ).toEqual([BUNDLE_TOOL]);
  });

  it("builds a channel contact's turn with no tool: an outsider sent it", async () => {
    expect(
      await toolsBuiltFor("agent:main:telegram:direct:42", {
        inputProvenance: { kind: "external_user", sourceChannel: "telegram" },
        senderIsOwner: false,
        ownerAuthoritySource: "none",
      }),
    ).toEqual([]);
  });

  it("builds a remote peer's turn with no tool", async () => {
    expect(
      await toolsBuiltFor("agent:main:main", {
        inputProvenance: { kind: "remote_peer", sourceChannel: "a2a", sourceSessionKey: "peer" },
      }),
    ).toEqual([]);
  });

  it("declares no deferred universe on a turn that failed closed, on a model that takes one", async () => {
    handedInputs = STALE_KERNEL;
    const remotePeer: Turn = {
      inputProvenance: { kind: "remote_peer", sourceChannel: "a2a", sourceSessionKey: "peer" },
    };
    // Nothing at all: no kernel, no bundle tool and no deferred definition.
    expect(await declaredToolsFor("agent:main:peer-chat", remotePeer)).toEqual([]);
    // THE CONTROL: the same inputs on the operator's turn declare the granted
    // tool as deferred, so the session above would have shown one if it had it.
    expect(await declaredToolsFor("agent:main:main", OPERATOR)).toContain("sessions_spawn");
  });
});
