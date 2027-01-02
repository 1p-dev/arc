/**
 * A tools phase that hands over nothing fails CLOSED for a turn somebody else
 * drives, whatever the road that lost it (the public endpoint review, N5).
 *
 * The three roads are real ones, taken through the real hook runner and the
 * real `resolvePromptBuildHookResult`: a handler that throws (the gateway's
 * runner catches it and resolves without that handler's result), a runner that
 * rejects (the resolver catches it), and no hook at all. Before this the
 * attempt answered all three with "no filter", and a visitor on a public link
 * was handed the whole jail floor, the seven withheld tools included. The
 * chats are real ones in the real store, and the controls are the same agent's
 * ordinary chat, where the old answer stands.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { a2aHostedSessionKey } from "../../../a2a/conversation/admission.js";
import { a2aContextKey } from "../../../a2a/conversation/correlation.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../../../a2a/conversation/return-route.js";
import {
  openTheLink,
  startOpenTestHarness,
  type OpenedLink,
  type OpenTestHarness,
} from "../../../a2a/open/open.test-helpers.js";
import { mintA2aOpenVisitorId } from "../../../a2a/open/visitor-ids.js";
import { openA2aContext } from "../../../a2a/store/contexts.js";
import { createA2aGrant } from "../../../a2a/store/grants.js";
import { A2A_INCOMING_GRANT_DIRECTION } from "../../../canon/a2a-grant-state.js";
import { mutateSessionStoreEntry, resolveStorePath } from "../../../config/sessions.js";
import { createHookRunner } from "../../../plugins/hooks.js";
import { createMockPluginRegistry } from "../../../plugins/hooks.test-helpers.js";
import type { PluginHookBeforePromptBuildResult } from "../../../plugins/types.js";
import type { InputProvenance, InputProvenanceKind } from "../../../sessions/input-provenance.js";
import type { MessageOrigin } from "../../../sessions/message-origin.js";
import { turnOriginIsOperator } from "../../pins/turn-origin-is-operator.js";
import { ENGRAM_AGENT_ID, PASSTHROUGH_AGENT_ID } from "../../policy/system-agents.js";
import type { SessionOwnerAuthoritySource } from "../../session-owner-authority.js";
import { LEAN_TOOL_KERNEL } from "../../tools/policy/lean-tool-kernel.js";
import {
  CONNECTION_CHAT_ONLY_TOOLS,
  OPEN_TURN_NOT_SANDBOXED_ALLOW,
  OPEN_TURN_TOOLS,
  OPEN_TURN_WITHHELD_TOOLS,
  resolveTurnToolDispatch,
} from "../../tools/policy/turn-allow-list.js";
import { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } from "../../turn-origin.js";
import { resolvePromptBuildHookResult } from "./attempt.js";
import {
  applyTurnToolsFilter,
  classifyEmptyToolDecision,
  EMPTY_DECISION_FAILED_CLOSED_ALLOW,
  jailStatusForTurn,
  resolveTurnDispatchExtras,
  resolveTurnToolsFailClosed,
  resolveTurnToolsFilter,
  shouldDeclareOwnerOnlyDeferred,
  TOOLS_PHASE_FAILED_CLOSED_ALLOW,
} from "./turn-tools-filter.js";

/** What a jailed agent's attempt builds: its whole floor, and one of its own tools. */
const JAIL_FLOOR = [...OPEN_TURN_TOOLS, ...OPEN_TURN_WITHHELD_TOOLS, ...CONNECTION_CHAT_ONLY_TOOLS, "sandbox_lookup"];
const BUILT = JAIL_FLOOR.map((name) => ({ name }));

type HookRunner = Parameters<typeof resolvePromptBuildHookResult>[0]["hookRunner"];

/** The gateway's runner (`catchErrors: true`), with a tools phase that throws. */
function runnerWhoseHandlerThrows(): HookRunner {
  const registry = createMockPluginRegistry([
    {
      hookName: "before_prompt_build",
      handler: () => {
        throw new Error("the tools phase broke");
      },
    },
  ]);
  return createHookRunner(registry, { catchErrors: true }) as unknown as HookRunner;
}

/** A runner whose whole call rejects, the road the resolver's own catch takes. */
function runnerThatRejects(): HookRunner {
  const registry = createMockPluginRegistry([
    {
      hookName: "before_prompt_build",
      handler: () => {
        throw new Error("the tools phase broke");
      },
    },
  ]);
  return createHookRunner(registry, { catchErrors: false }) as unknown as HookRunner;
}

const ROADS: Array<[string, () => HookRunner | null]> = [
  ["a handler the runner catches", runnerWhoseHandlerThrows],
  ["a runner that rejects", runnerThatRejects],
  ["no hook at all", () => null],
];

/** The tools one turn is built with, from the tools phase to the filtered list. */
async function toolsFor(params: {
  sessionKey: string;
  agentId?: string;
  hookRunner: HookRunner | null;
  inputProvenanceKind?: InputProvenanceKind;
  senderIsOwner?: boolean;
  jailStatus?: "jailed" | "not_jailed" | "unknown";
  fromInside?: boolean;
}): Promise<string[]> {
  const agentId = params.agentId ?? harness.agentId;
  const toolsPhaseResult: PluginHookBeforePromptBuildResult = await resolvePromptBuildHookResult({
    prompt: "hello",
    messages: [],
    hookCtx: { agentId, sessionKey: params.sessionKey },
    hookRunner: params.hookRunner,
    phase: "tools",
  });
  // The attempt asks only when the inputs are missing; so does this.
  expect(toolsPhaseResult.toolVisibilityInputs).toBeUndefined();
  const failClosed = resolveTurnToolsFailClosed({
    sessionKey: params.sessionKey,
    agentId,
    inputProvenanceKind: params.inputProvenanceKind,
    senderIsOwner: params.senderIsOwner,
    jailStatus: params.jailStatus,
    fromInside: params.fromInside,
  });
  const filter = resolveTurnToolsFilter({ toolsPhaseResult, decidedAllow: undefined, failClosed });
  return applyTurnToolsFilter(BUILT, filter).tools.map((tool) => tool.name);
}

let harness: OpenTestHarness;
let link: OpenedLink;

/** A hosted conversation under `grantId`, in the chat the admission would mint. */
async function hostedChat(grantId: string): Promise<string> {
  const peerContextId = mintA2aOpenVisitorId().storedId;
  const localSessionKey = a2aHostedSessionKey({
    localAgentId: harness.agentId,
    contextKey: a2aContextKey(grantId, peerContextId),
  });
  await openA2aContext({
    grantId,
    role: "server",
    peerContextId,
    localSessionKey,
    localAgentId: harness.agentId,
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
  });
  return localSessionKey;
}

beforeEach(async () => {
  harness = await startOpenTestHarness({ prefix: "turn-tools-filter-" });
  link = await openTheLink(harness);
});

afterEach(() => {
  harness.dispose();
});

describe("a tools phase that hands over nothing", () => {
  for (const [road, runner] of ROADS) {
    it(`gives a visitor's turn on a public link no tool at all: ${road}`, async () => {
      const visitor = await toolsFor({ sessionKey: await hostedChat(link.grantId), hookRunner: runner() });
      for (const name of OPEN_TURN_WITHHELD_TOOLS) {
        expect(visitor, `${name} in a visitor's turn`).not.toContain(name);
      }
      expect(visitor).toEqual([]);

      // THE CONTROL: an unjailed agent on an inside turn keeps the old answer,
      // while a jailed agent on a non-A2A channel turn also fails closed.
      const ordinary = await toolsFor({
        sessionKey: "agent:main:main",
        agentId: "main",
        hookRunner: runner(),
        jailStatus: "not_jailed",
        fromInside: true,
      });
      expect(ordinary).toEqual(JAIL_FLOOR);

      const jailedChannel = await toolsFor({
        sessionKey: `agent:${harness.agentId}:telegram:direct:42`,
        agentId: harness.agentId,
        hookRunner: runner(),
        fromInside: false,
      });
      expect(jailedChannel).toEqual([]);
    });
  }

  it("fails closed when the tools phase hands over nothing on a jailed, unknown-jail, or outside turn", async () => {
    expect(
      resolveTurnToolsFailClosed({
        sessionKey: `agent:${harness.agentId}:telegram:direct:42`,
        agentId: harness.agentId,
        fromInside: false,
      }),
    ).toBe("jailed");
    expect(
      resolveTurnToolsFailClosed({
        sessionKey: "agent:main:main",
        agentId: "main",
        jailStatus: "unknown",
        fromInside: true,
      }),
    ).toBe("jail_unknown");
    expect(
      resolveTurnToolsFailClosed({
        sessionKey: "agent:main:telegram:direct:42",
        agentId: "main",
        jailStatus: "not_jailed",
        fromInside: false,
      }),
    ).toBe("outside_turn");
    expect(
      await toolsFor({
        sessionKey: "agent:main:telegram:direct:42",
        agentId: "main",
        hookRunner: runnerWhoseHandlerThrows(),
        jailStatus: "not_jailed",
        fromInside: false,
      }),
    ).toEqual([]);
    expect(
      await toolsFor({
        sessionKey: "agent:main:main",
        agentId: "main",
        hookRunner: runnerWhoseHandlerThrows(),
        jailStatus: "unknown",
        fromInside: true,
      }),
    ).toEqual([]);
    // Passthrough stays unfiltered for outside API turns outside a jail or hosted chat.
    expect(
      resolveTurnToolsFailClosed({
        sessionKey: `agent:${PASSTHROUGH_AGENT_ID}:main`,
        agentId: PASSTHROUGH_AGENT_ID,
        jailStatus: "not_jailed",
        fromInside: false,
      }),
    ).toBeNull();
  });

  it("gives a connected instance's chat no tool at all, whoever typed the turn", async () => {
    const grant = await createA2aGrant({
      direction: A2A_INCOMING_GRANT_DIRECTION,
      granteePeerId: harness.selfPeerId,
      publicationId: harness.publicationId,
      state: "active",
    });
    const chat = await hostedChat(grant.grantId);
    expect(resolveTurnToolsFailClosed({ sessionKey: chat })).toBe("connection_chat");
    expect(await toolsFor({ sessionKey: chat, hookRunner: runnerWhoseHandlerThrows() })).toEqual([]);
    // The owner whispering in that chat does not widen it on this path either.
    expect(await toolsFor({ sessionKey: chat, hookRunner: runnerWhoseHandlerThrows(), senderIsOwner: true })).toEqual(
      [],
    );
  });

  it("gives a remote peer's turn no tool at all wherever it lands, unless the operator's own harness acts for them", async () => {
    const ordinary = "agent:main:main";
    expect(
      await toolsFor({
        sessionKey: ordinary,
        agentId: "main",
        hookRunner: runnerThatRejects(),
        inputProvenanceKind: "remote_peer",
        jailStatus: "not_jailed",
        fromInside: false,
      }),
    ).toEqual([]);
    // A harness the operator connected with the owner switch is the operator.
    expect(
      await toolsFor({
        sessionKey: ordinary,
        agentId: "main",
        hookRunner: runnerThatRejects(),
        inputProvenanceKind: "remote_peer",
        senderIsOwner: true,
        jailStatus: "not_jailed",
        fromInside: true,
      }),
    ).toEqual(JAIL_FLOOR);
  });

  it("narrows, and never widens, a plain filter another plugin returned", () => {
    const withheld = resolveTurnToolsFilter({
      toolsPhaseResult: { tools: { allow: ["read", "timer"], deny: ["todo"] } },
      decidedAllow: undefined,
      failClosed: "public_link",
    });
    expect(applyTurnToolsFilter(BUILT, withheld).tools).toEqual([]);
    // The tools phase's own failure arm answers a sentinel of its own; the two
    // together are still nothing.
    const phaseArm = resolveTurnToolsFilter({
      toolsPhaseResult: { tools: { allow: [...OPEN_TURN_NOT_SANDBOXED_ALLOW] } },
      decidedAllow: undefined,
      failClosed: "public_link",
    });
    expect(applyTurnToolsFilter(BUILT, phaseArm).tools).toEqual([]);
    // The sentinel names no tool, and it is not the empty list that means "no filter".
    expect(TOOLS_PHASE_FAILED_CLOSED_ALLOW.length).toBe(1);
    expect(JAIL_FLOOR).not.toContain(TOOLS_PHASE_FAILED_CLOSED_ALLOW[0]);
  });

  it("leaves the decided path as it was: the decider's list, in its own order, merged with plain filters", () => {
    const decided = resolveTurnToolsFilter({
      toolsPhaseResult: { toolVisibilityInputs: {} as never, tools: { deny: ["sandbox_search"] } },
      decidedAllow: ["sandbox_search", "read", "missing_tool"],
      failClosed: null,
    });
    expect(applyTurnToolsFilter(BUILT, decided)).toEqual({
      tools: [{ name: "read" }],
      droppedFromAllow: ["missing_tool"],
    });
  });
});

/**
 * A tools phase that handed over inputs, and a decider that still answered with
 * no tool. That answer meant "no filter": every tool the attempt built, in
 * full, nothing deferred. On mai (2026-11-10) a freshly created agent's policy
 * read came back empty and its every call carried 91 schemas; on a stranger's
 * turn the same answer would skip the narrowing the decider applies for them.
 * The chats below are real ones in the real store; the decision is the empty
 * one, and the attempt asks `resolveTurnToolsFailClosed` on that path too.
 */
describe("a decider that answers with no tool", () => {
  /** What the attempt builds for an ordinary agent: the kernel and the rest. */
  const ORDINARY_BUILT = [...LEAN_TOOL_KERNEL, "read", "exec", "web_search", "oc_vault"].map((name) => ({ name }));
  /** The operator in their own web chat. */
  const OPERATOR = { senderIsOwner: true, ownerAuthoritySource: "connection" as const };

  type Turn = {
    sessionKey: string;
    agentId: string;
    isSandbox: boolean;
    built: Array<{ name: string }>;
    provenance?: InputProvenance;
    /** A turn a timer, a notice or a job's callback started: a system entry, no provenance. */
    systemEntry?: boolean;
    senderIsOwner?: boolean;
    ownerAuthoritySource?: SessionOwnerAuthoritySource;
  };

  /** The filter for one turn, with the attempt's two questions asked the way it asks them. */
  function toolsForEmptyDecision(turn: Turn): string[] {
    // The origin the run holds, read from the turn's facts when it starts.
    const runId = `run-empty-decision-${(runs += 1)}`;
    holdRunTurnOrigin(
      runId,
      readTurnOrigin({
        sessionKey: turn.sessionKey,
        inputProvenance: turn.provenance,
        inputSystemEntry: turn.systemEntry ? { type: "system-notice" } : undefined,
        senderIsOwner: turn.senderIsOwner,
        ownerAuthoritySource: turn.ownerAuthoritySource,
      }),
    );
    const fromInside = turnOriginIsOperator(runId);
    const failClosed = resolveTurnToolsFailClosed({
      sessionKey: turn.sessionKey,
      agentId: turn.agentId,
      inputProvenanceKind: turn.provenance?.kind,
      senderIsOwner: turn.senderIsOwner,
      jailStatus: turn.isSandbox ? "jailed" : "not_jailed",
      fromInside,
    });
    const filter = resolveTurnToolsFilter({
      toolsPhaseResult: { toolVisibilityInputs: { agentId: turn.agentId, isSandbox: turn.isSandbox } as never },
      decidedAllow: [],
      failClosed,
      fromInside,
    });
    return applyTurnToolsFilter(turn.built, filter).tools.map((tool) => tool.name);
  }

  let runs = 0;
  afterEach(() => {
    resetRunTurnOriginsForTest();
  });

  it("gives a visitor's turn on a public link no tool at all, jailed or not", async () => {
    const chat = await hostedChat(link.grantId);
    for (const isSandbox of [true, false]) {
      expect(
        toolsForEmptyDecision({ sessionKey: chat, agentId: harness.agentId, isSandbox, built: BUILT, ...OPERATOR }),
      ).toEqual([]);
    }
  });

  it("gives a connected instance's chat no tool at all, the owner typing in it included", async () => {
    const grant = await createA2aGrant({
      direction: A2A_INCOMING_GRANT_DIRECTION,
      granteePeerId: harness.selfPeerId,
      publicationId: harness.publicationId,
      state: "active",
    });
    const chat = await hostedChat(grant.grantId);
    for (const owner of [{ senderIsOwner: false }, OPERATOR]) {
      expect(
        toolsForEmptyDecision({
          sessionKey: chat,
          agentId: harness.agentId,
          isSandbox: false,
          built: ORDINARY_BUILT,
          ...owner,
        }),
      ).toEqual([]);
    }
  });

  it("gives a remote peer's turn no tool at all, even on an agent named like a system agent", () => {
    for (const agentId of [harness.agentId, PASSTHROUGH_AGENT_ID, ENGRAM_AGENT_ID]) {
      expect(
        toolsForEmptyDecision({
          sessionKey: `agent:${agentId}:main`,
          agentId,
          isSandbox: false,
          built: ORDINARY_BUILT,
          provenance: { kind: "remote_peer", sourceChannel: "a2a" },
        }),
      ).toEqual([]);
    }
  });

  it("gives an outsider's turn in the agent's own chat no tool at all: a channel contact, an app on the API", () => {
    const outsiders: Turn[] = [
      // A Telegram contact who is not the owner.
      {
        sessionKey: "agent:pip:telegram:direct:42",
        agentId: "pip",
        isSandbox: false,
        built: ORDINARY_BUILT,
        provenance: { kind: "external_user", sourceChannel: "telegram" },
        senderIsOwner: false,
        ownerAuthoritySource: "none",
      },
      // An app on the HTTP API, even with the operator's key behind it.
      {
        sessionKey: "agent:pip:main",
        agentId: "pip",
        isSandbox: false,
        built: ORDINARY_BUILT,
        provenance: { kind: "external_user", sourceChannel: "openai-http" },
        ...OPERATOR,
      },
      // A cron or hook run: the owner flag, with no resolver behind it.
      {
        sessionKey: "agent:pip:cron:job-1",
        agentId: "pip",
        isSandbox: false,
        built: ORDINARY_BUILT,
        senderIsOwner: true,
      },
      // A sender nothing vouched for.
      { sessionKey: "agent:pip:main", agentId: "pip", isSandbox: false, built: ORDINARY_BUILT },
      // A teammate's message carrying a contact's origin, and one carrying none.
      {
        sessionKey: "agent:pip:main",
        agentId: "pip",
        isSandbox: false,
        built: ORDINARY_BUILT,
        provenance: { kind: "inter_session", sourceSessionKey: "agent:main:main", origin: "contact" },
        ...OPERATOR,
      },
      {
        sessionKey: "agent:pip:main",
        agentId: "pip",
        isSandbox: false,
        built: ORDINARY_BUILT,
        provenance: { kind: "inter_session", sourceSessionKey: "agent:main:main" },
        ...OPERATOR,
      },
    ];
    for (const turn of outsiders) {
      expect(toolsForEmptyDecision(turn), JSON.stringify(turn.provenance ?? "none")).toEqual([]);
    }
  });

  it("gives a jailed agent no tool at all on the operator's own turn: its floor is its whole surface", () => {
    expect(
      toolsForEmptyDecision({
        sessionKey: `agent:${harness.agentId}:main`,
        agentId: harness.agentId,
        isSandbox: true,
        built: BUILT,
        ...OPERATOR,
      }),
    ).toEqual([]);
    expect(EMPTY_DECISION_FAILED_CLOSED_ALLOW).toHaveLength(1);
    expect(JAIL_FLOOR).not.toContain(EMPTY_DECISION_FAILED_CLOSED_ALLOW[0]);
  });

  it("gives an ordinary agent the lean kernel on a turn from inside: the operator, their harness, a teammate, a timer, the system", () => {
    const inside: Array<Pick<Turn, "provenance" | "systemEntry" | "senderIsOwner" | "ownerAuthoritySource">> = [
      OPERATOR,
      {
        provenance: { kind: "remote_peer", sourceChannel: "a2a" },
        senderIsOwner: true,
        ownerAuthoritySource: "delegated",
      },
      // A teammate's message, carrying the operator's turn's origin.
      { provenance: { kind: "inter_session", sourceSessionKey: "agent:main:main", origin: "operator" } },
      // A timer, a notice or a job's callback: a system entry and no
      // provenance, whatever the owner fields say.
      { systemEntry: true },
      { systemEntry: true, senderIsOwner: true },
      { provenance: { kind: "internal_system", sourceChannel: "timer" } },
    ];
    for (const turn of inside) {
      expect(
        toolsForEmptyDecision({
          sessionKey: "agent:pip:main",
          agentId: "pip",
          isSandbox: false,
          built: ORDINARY_BUILT,
          ...turn,
        }),
        JSON.stringify(turn),
      ).toEqual([...LEAN_TOOL_KERNEL]);
    }
  });

  it("leaves Engram and passthrough unfiltered on a turn from inside: their surfaces are clamped where they are built", () => {
    for (const agentId of [ENGRAM_AGENT_ID, PASSTHROUGH_AGENT_ID]) {
      expect(
        resolveTurnToolsFilter({
          toolsPhaseResult: { toolVisibilityInputs: { agentId, isSandbox: false } as never },
          decidedAllow: [],
          failClosed: null,
          fromInside: true,
        }),
      ).toBeUndefined();
    }
  });

  it("leaves passthrough unfiltered for an app on the API, its usual caller, and fails it closed only in a jail or a hosted chat", () => {
    const passthrough = { agentId: PASSTHROUGH_AGENT_ID, isSandbox: false };
    // Every passthrough request has an empty decision and comes from outside:
    // failed closed, each one would warn and withhold nothing.
    expect(classifyEmptyToolDecision({ inputs: passthrough, failClosed: null, fromInside: false })).toBe("unfiltered");
    expect(
      classifyEmptyToolDecision({ inputs: { ...passthrough, isSandbox: true }, failClosed: null, fromInside: false }),
    ).toBe("failed_closed");
    for (const failClosed of ["public_link", "connection_chat", "remote_peer"] as const) {
      expect(classifyEmptyToolDecision({ inputs: passthrough, failClosed, fromInside: true })).toBe("failed_closed");
    }
  });

  it("fails Engram closed on a turn from outside: it owns tools, so only a turn from inside leaves it unfiltered", () => {
    const engram = { agentId: ENGRAM_AGENT_ID, isSandbox: false };
    expect(classifyEmptyToolDecision({ inputs: engram, failClosed: null, fromInside: false })).toBe("failed_closed");
    expect(classifyEmptyToolDecision({ inputs: engram, failClosed: null, fromInside: true })).toBe("unfiltered");
  });

  it("keeps a plain filter another plugin returned on top of the fallback", () => {
    const filter = resolveTurnToolsFilter({
      toolsPhaseResult: {
        toolVisibilityInputs: { agentId: "pip", isSandbox: false } as never,
        tools: { deny: ["skills_load"] },
      },
      decidedAllow: [],
      failClosed: null,
      fromInside: true,
    });
    expect(applyTurnToolsFilter(ORDINARY_BUILT, filter).tools.map((tool) => tool.name)).toEqual(
      LEAN_TOOL_KERNEL.filter((name) => name !== "skills_load"),
    );
  });

  it("dispatches none of a session's loads on a turn whose empty decision failed closed", () => {
    // The real decider, on a model that takes a deferred universe: a stored
    // kernel the policy no longer grants leaves the kernel empty, while the
    // session's load of a granted tool stays dispatchable outside it.
    const dispatch = resolveTurnToolDispatch(
      {
        agentId: "pip",
        isSandbox: false,
        effective: { forceLoaded: ["dropped_tool"], hinted: [] },
        allowlist: ["web_search"],
        toolPolicy: { alsoAllow: ["web_search"] },
        loadedTools: ["web_search"],
        registryToolNames: ["dropped_tool", "web_search"],
        modeForcedTools: [],
      },
      { supportsDeferredToolUniverse: true, senderIsOwner: false },
    );
    expect(dispatch.kernel).toEqual([]);
    expect(dispatch.dispatchable).toContain("web_search");

    const extras = (emptyToolDecision: "failed_closed" | "kernel") =>
      resolveTurnDispatchExtras({
        dispatchable: dispatch.dispatchable,
        emptyToolDecision,
        runToolNames: ["web_search", "read"],
        deny: [],
      });
    expect(extras("failed_closed")).toEqual([]);
    expect(extras("kernel")).toEqual(["web_search"]);
  });
});

describe("jailStatusForTurn", () => {
  it("keeps tools on unknown status only for the operator's own turn: the owner flag and an operator origin", () => {
    const unknown = (senderIsOwner?: boolean, fromInside?: boolean) =>
      jailStatusForTurn({ jailStatus: "unknown", senderIsOwner, fromInside });
    expect(unknown(true, true)).toBe("not_jailed");
    expect(unknown(true, false)).toBe("unknown");
    expect(unknown(true, undefined)).toBe("unknown");
    expect(unknown(false, true)).toBe("unknown");
    expect(unknown(undefined, undefined)).toBe("unknown");
    // A known answer is never changed, the owner's included.
    expect(jailStatusForTurn({ jailStatus: "jailed", senderIsOwner: true, fromInside: true })).toBe("jailed");
    expect(jailStatusForTurn({ jailStatus: "not_jailed" })).toBe("not_jailed");
  });

  it("is what resolveTurnToolsFailClosed reads", () => {
    const failClosed = (senderIsOwner: boolean, fromInside: boolean) =>
      resolveTurnToolsFailClosed({ agentId: "main", jailStatus: "unknown", senderIsOwner, fromInside });
    expect(failClosed(true, true)).toBeNull();
    expect(failClosed(true, false)).toBe("jail_unknown");
    expect(failClosed(false, true)).toBe("jail_unknown");
  });
});

describe("shouldDeclareOwnerOnlyDeferred", () => {
  const OWNER_CHAT = "agent:main:aa:owner-deferred-test";

  async function seedOwnerChat(sessionKey = OWNER_CHAT, ownerAuthority = true) {
    const storePath = resolveStorePath(undefined, { agentId: "main" });
    await mutateSessionStoreEntry({
      storePath,
      sessionKey,
      mutate: (existing) => ({
        ...existing,
        sessionId: "owner-deferred-session",
        updatedAt: Date.now(),
        ownerAuthority,
      }),
    });
  }

  function baseParams(
    overrides: Partial<Parameters<typeof shouldDeclareOwnerOnlyDeferred>[0]> = {},
  ): Parameters<typeof shouldDeclareOwnerOnlyDeferred>[0] {
    return {
      agentId: "main",
      sessionKey: OWNER_CHAT,
      supportsDeferredToolUniverse: true,
      senderIsOwner: false,
      disabled: false,
      sandboxed: false,
      telephonyTurn: false,
      messageProvider: "internal",
      messageChannel: "internal",
      inputProvenance: {
        kind: "inter_session",
        sourceTool: "teammate",
        origin: "operator",
        ownerAuthorityWithheld: true,
      },
      runId: "run-inside-1",
      ...overrides,
    };
  }

  afterEach(() => {
    resetRunTurnOriginsForTest();
  });

  it("returns true for all four inside non-owner turn inputs in an owner's own local chat", async () => {
    await seedOwnerChat();
    const insideTurns: Array<{
      label: string;
      runId: string;
      inputProvenance: InputProvenance;
      inputSystemEntry?: unknown;
      ownerAuthorityWithheld?: boolean;
    }> = [
      {
        label: "coding harness manager_respond",
        runId: "run-harness-report",
        inputProvenance: {
          kind: "remote_peer",
          sourceChannel: "mcp",
          sourceTool: "chat_send",
          origin: "operator",
        },
      },
      {
        label: "harness progress notice (acp-progress)",
        runId: "run-acp-progress",
        inputProvenance: {
          kind: "internal_system",
          sourceTool: "acp-progress",
          origin: "operator",
        },
        inputSystemEntry: { type: "acp-progress", text: "progress" },
      },
      {
        label: "teammate message from a withheld turn",
        runId: "run-teammate-withheld",
        inputProvenance: {
          kind: "inter_session",
          sourceTool: "teammate",
          origin: "operator",
          ownerAuthorityWithheld: true,
        },
      },
      {
        label: "timer callback from a withheld turn",
        runId: "run-timer-withheld",
        inputProvenance: {
          kind: "internal_system",
          origin: "operator",
          ownerAuthorityWithheld: true,
        },
        inputSystemEntry: { type: "timer-callback", data: { ownerAuthorityWithheld: true } },
        ownerAuthorityWithheld: true,
      },
    ];

    for (const entry of insideTurns) {
      const origin = readTurnOrigin({
        sessionKey: OWNER_CHAT,
        senderIsOwner: false,
        inputProvenance: entry.inputProvenance,
        inputSystemEntry: entry.inputSystemEntry,
        ownerAuthorityWithheld: entry.ownerAuthorityWithheld,
      });
      holdRunTurnOrigin(entry.runId, origin, OWNER_CHAT);
      expect(
        shouldDeclareOwnerOnlyDeferred(
          baseParams({
            runId: entry.runId,
            inputProvenance: entry.inputProvenance,
          }),
        ),
        entry.label,
      ).toBe(true);
    }
  });

  it("returns false when senderIsOwner is true", async () => {
    await seedOwnerChat();
    holdRunTurnOrigin("run-owner", { origin: "operator", passedOn: false }, OWNER_CHAT);
    expect(shouldDeclareOwnerOnlyDeferred(baseParams({ runId: "run-owner", senderIsOwner: true }))).toBe(false);
  });

  it("returns false when supportsDeferredToolUniverse is false", async () => {
    await seedOwnerChat();
    holdRunTurnOrigin("run-no-deferred", { origin: "operator", passedOn: true }, OWNER_CHAT);
    expect(
      shouldDeclareOwnerOnlyDeferred(baseParams({ runId: "run-no-deferred", supportsDeferredToolUniverse: false })),
    ).toBe(false);
  });

  it("returns false when tools are disabled (passthrough, engram, or disableTools)", async () => {
    await seedOwnerChat();
    holdRunTurnOrigin("run-disabled", { origin: "operator", passedOn: true }, OWNER_CHAT);
    expect(shouldDeclareOwnerOnlyDeferred(baseParams({ runId: "run-disabled", disabled: true }))).toBe(false);
  });

  it("returns false when sandboxed is true", async () => {
    await seedOwnerChat();
    holdRunTurnOrigin("run-sandboxed", { origin: "operator", passedOn: true }, OWNER_CHAT);
    expect(shouldDeclareOwnerOnlyDeferred(baseParams({ runId: "run-sandboxed", sandboxed: true }))).toBe(false);
  });

  it("returns false for a jailed agent", async () => {
    const jailedKey = `agent:${harness.agentId}:aa:jailed-chat`;
    await mutateSessionStoreEntry({
      storePath: resolveStorePath(undefined, { agentId: harness.agentId }),
      sessionKey: jailedKey,
      mutate: (existing) => ({ ...existing, sessionId: "jailed-sess", updatedAt: Date.now(), ownerAuthority: true }),
    });
    holdRunTurnOrigin("run-jailed", { origin: "operator", passedOn: true }, jailedKey);
    expect(
      shouldDeclareOwnerOnlyDeferred(
        baseParams({ agentId: harness.agentId, sessionKey: jailedKey, runId: "run-jailed" }),
      ),
    ).toBe(false);
  });

  it("returns false for a telephony turn", async () => {
    await seedOwnerChat();
    holdRunTurnOrigin("run-phone", { origin: "operator", passedOn: true }, OWNER_CHAT);
    expect(shouldDeclareOwnerOnlyDeferred(baseParams({ runId: "run-phone", telephonyTurn: true }))).toBe(false);
  });

  it("returns false for a voice turn", async () => {
    const voiceKey = "agent:main:voice:call-1";
    await seedOwnerChat(voiceKey);
    holdRunTurnOrigin("run-voice", { origin: "operator", passedOn: true }, voiceKey);
    expect(
      shouldDeclareOwnerOnlyDeferred(
        baseParams({ runId: "run-voice", sessionKey: voiceKey, messageProvider: "voice", messageChannel: "voice" }),
      ),
    ).toBe(false);
  });

  it("returns false for external_user provenance", async () => {
    await seedOwnerChat();
    holdRunTurnOrigin("run-ext", { origin: "operator", passedOn: true }, OWNER_CHAT);
    expect(
      shouldDeclareOwnerOnlyDeferred(
        baseParams({ runId: "run-ext", inputProvenance: { kind: "external_user", sourceChannel: "webchat" } }),
      ),
    ).toBe(false);
  });

  it("returns false for an app provenance", async () => {
    await seedOwnerChat();
    holdRunTurnOrigin("run-app", { origin: "operator", passedOn: true }, OWNER_CHAT);
    expect(
      shouldDeclareOwnerOnlyDeferred(
        baseParams({
          runId: "run-app",
          inputProvenance: { kind: "internal_system", app: { name: "Raycast" } },
        }),
      ),
    ).toBe(false);
  });

  it("returns false for an origin: trusted relay in the owner's own chat", async () => {
    await seedOwnerChat();
    holdRunTurnOrigin("run-trusted", { origin: "trusted", passedOn: true }, OWNER_CHAT);
    expect(
      shouldDeclareOwnerOnlyDeferred(
        baseParams({
          runId: "run-trusted",
          inputProvenance: { kind: "inter_session", sourceTool: "teammate", origin: "trusted" },
        }),
      ),
    ).toBe(false);
  });

  it.each<MessageOrigin>(["remote", "contact", "direct", "group", "phone", "hook", "cron", "api"])(
    "returns false when held turn origin is outside (%s)",
    async (origin) => {
      await seedOwnerChat();
      const runId = `run-outside-${origin}`;
      holdRunTurnOrigin(runId, { origin, passedOn: true }, OWNER_CHAT);
      expect(shouldDeclareOwnerOnlyDeferred(baseParams({ runId }))).toBe(false);
    },
  );

  it("returns false when held turn origin is doorDefault, unreadable, unverified, or sessionRefused", async () => {
    await seedOwnerChat();
    holdRunTurnOrigin("run-door-default", { origin: "operator", passedOn: true, doorDefault: true }, OWNER_CHAT);
    expect(shouldDeclareOwnerOnlyDeferred(baseParams({ runId: "run-door-default" }))).toBe(false);

    holdRunTurnOrigin("run-unreadable", { origin: "operator", passedOn: true, unreadable: true }, OWNER_CHAT);
    expect(shouldDeclareOwnerOnlyDeferred(baseParams({ runId: "run-unreadable" }))).toBe(false);

    holdRunTurnOrigin(
      "run-unverified",
      { origin: "operator", passedOn: true, unverifiedReason: "no-turn-start" },
      OWNER_CHAT,
    );
    expect(shouldDeclareOwnerOnlyDeferred(baseParams({ runId: "run-unverified" }))).toBe(false);

    holdRunTurnOrigin("run-session-refused", { origin: "operator", passedOn: true, sessionRefused: true }, OWNER_CHAT);
    expect(shouldDeclareOwnerOnlyDeferred(baseParams({ runId: "run-session-refused" }))).toBe(false);
  });

  it("returns false when held turn origin is missing or sessionKey is missing", async () => {
    await seedOwnerChat();
    expect(shouldDeclareOwnerOnlyDeferred(baseParams({ runId: "run-not-held" }))).toBe(false);
    holdRunTurnOrigin("run-no-key", { origin: "operator", passedOn: true }, OWNER_CHAT);
    expect(shouldDeclareOwnerOnlyDeferred(baseParams({ runId: "run-no-key", sessionKey: undefined }))).toBe(false);
  });

  it("returns false for an unstamped session (no ownerAuthority)", async () => {
    const unstampedKey = "agent:main:aa:unstamped-chat";
    await seedOwnerChat(unstampedKey, false);
    holdRunTurnOrigin("run-unstamped", { origin: "operator", passedOn: true }, unstampedKey);
    expect(shouldDeclareOwnerOnlyDeferred(baseParams({ runId: "run-unstamped", sessionKey: unstampedKey }))).toBe(
      false,
    );
  });

  it("returns false for a group chat, contact DM, or hosted A2A chat", async () => {
    const groupKey = "agent:main:slack:group:g1";
    await seedOwnerChat(groupKey);
    holdRunTurnOrigin("run-group", { origin: "operator", passedOn: true }, groupKey);
    expect(shouldDeclareOwnerOnlyDeferred(baseParams({ runId: "run-group", sessionKey: groupKey }))).toBe(false);

    const dmKey = "agent:main:telegram:direct:999";
    await seedOwnerChat(dmKey);
    holdRunTurnOrigin("run-dm", { origin: "operator", passedOn: true }, dmKey);
    expect(shouldDeclareOwnerOnlyDeferred(baseParams({ runId: "run-dm", sessionKey: dmKey }))).toBe(false);

    const hostedKey = await hostedChat(link.grantId);
    await seedOwnerChat(hostedKey);
    holdRunTurnOrigin("run-hosted", { origin: "operator", passedOn: true }, hostedKey);
    expect(shouldDeclareOwnerOnlyDeferred(baseParams({ runId: "run-hosted", sessionKey: hostedKey }))).toBe(false);
  });

  it("fails closed to false when passesOn returns false or any read throws", async () => {
    await seedOwnerChat();
    holdRunTurnOrigin("run-throws", { origin: "operator", passedOn: true }, OWNER_CHAT);
    expect(shouldDeclareOwnerOnlyDeferred(baseParams({ runId: "run-throws", passesOn: () => false }))).toBe(false);
    expect(
      shouldDeclareOwnerOnlyDeferred(
        baseParams({
          runId: "run-throws",
          passesOn: () => {
            throw new Error("store unreadable");
          },
        }),
      ),
    ).toBe(false);
  });
});
