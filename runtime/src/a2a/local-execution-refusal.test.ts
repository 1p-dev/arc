import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The compiler asks the loaded channel plugin to turn a binding into a target.
 * Nothing is loaded in a unit run, so without this the compiler returns zero
 * rules and the channel case below would pass while proving nothing. The stub
 * is the smallest thing that makes a rule compile for BOTH agents, so the only
 * reason the imported one is missing from the result is the guard.
 */
const channelPluginMocks = vi.hoisted(() => ({ getChannelPlugin: vi.fn() }));
vi.mock("../channels/plugins/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../channels/plugins/index.js")>()),
  getChannelPlugin: channelPluginMocks.getChannelPlugin,
}));

import { isRegisteredAgentId, resolveDefaultAgentId } from "../agents/agent-scope.js";
import { isImportedAgentId } from "../agents/policy/imported-agents.js";
import { isAuthorizedSessionAgent } from "../agents/session-agent-authority.js";
import { checkAgentChatTargetAccess, type AgentChatToolContext } from "../agents/team-chat/target.js";
import { primeCompiledBindingRegistry } from "../channels/plugins/configured-binding-compiler.js";
import { registerConfiguredBindingConsumer } from "../channels/plugins/configured-binding-consumers.js";
import type { PlayerOneConfig } from "../config/config.js";
import { buildAgentMainSessionKey } from "../routing/session-key.js";
import { type A2aTestEnvironment, createA2aTestEnvironment } from "./a2a.test-helpers.js";

/**
 * No local execution surface may run an imported agent.
 *
 * An `a2a` entry is registered, rostered and assignable, and it executes on
 * another instance. Every local path that turns an agent id into a running turn
 * has to refuse it, and refuse it VISIBLY -- never silently, never by falling
 * back to main, and never by running it here under its name.
 *
 * The case that BITES is `refuses every session-authority entry point`: that
 * one check is what chat, teammate delivery, subagent spawn, ACP spawn, session
 * input, tool invocation, the node-event surfaces and the agent command all
 * consult, so a regression there reopens eight doors at once and each of them
 * would look like an ordinary local dispatch.
 *
 * The other two are the paths that do NOT go through it and were found by the
 * independent review, not by reading: isolated cron resolves local workspace
 * and model state and calls the runners directly, and channel dispatch reads
 * the compiled routing table without asking any authority at all. Their guards
 * are separate, so their tests are separate.
 */

const IMPORTED = "acme-researcher";
const LOCAL = "wanda";

let env: A2aTestEnvironment;

function configWith(agents: Array<Record<string, unknown>>): PlayerOneConfig {
  env.writeAgentsConfig(agents);
  return { agents: { list: agents } } as unknown as PlayerOneConfig;
}

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-execution-");
});

afterEach(() => {
  env.dispose();
});

describe("the shared session authority", () => {
  // THE ONE THAT BITES.
  it("refuses every session-authority entry point", () => {
    const cfg = configWith([{ id: IMPORTED, runtime: { type: "a2a" } }, { id: LOCAL }]);
    expect(isImportedAgentId(IMPORTED)).toBe(true);

    // Chat, teammate, spawn, session input, tool invocation and the rest all
    // reach this one function. Refused, while the local agent beside it is not.
    expect(isAuthorizedSessionAgent({ cfg, sessionKey: buildAgentMainSessionKey({ agentId: IMPORTED }) })).toBe(false);
    expect(isAuthorizedSessionAgent({ cfg, sessionKey: buildAgentMainSessionKey({ agentId: LOCAL }) })).toBe(true);
  });

  it("refuses it under every session key shape that names it", () => {
    const cfg = configWith([{ id: IMPORTED, runtime: { type: "a2a" } }]);
    for (const sessionKey of [
      buildAgentMainSessionKey({ agentId: IMPORTED }),
      `agent:${IMPORTED}:main`,
      `agent:${IMPORTED}:telegram:12345`,
    ]) {
      expect(isAuthorizedSessionAgent({ cfg, sessionKey })).toBe(false);
    }
  });

  it("leaves it registered, because the roster still shows it", () => {
    // Registration and dispatch eligibility are separate claims. Refusing to
    // START it must not make it vanish, or the operator loses the row that
    // tells them the connection exists and what state it is in.
    const cfg = configWith([{ id: IMPORTED, runtime: { type: "a2a" } }]);
    expect(isRegisteredAgentId(cfg, IMPORTED)).toBe(true);
  });
});

describe("the paths that do not consult it", () => {
  it("never makes an imported agent the instance default", async () => {
    // Nothing stops an operator marking one default by hand, and this resolver
    // is the fallback for every path with no better answer.
    const cfg = configWith([
      { id: IMPORTED, runtime: { type: "a2a" }, default: true },
      { id: LOCAL, default: true },
    ]);
    expect(resolveDefaultAgentId(cfg)).toBe(LOCAL);
  });

  it("falls back to the platform default rather than to an imported agent", async () => {
    const cfg = configWith([{ id: IMPORTED, runtime: { type: "a2a" }, default: true }]);
    expect(resolveDefaultAgentId(cfg)).not.toBe(IMPORTED);
  });

  it("drops a channel binding that names an imported agent", () => {
    // Consumers register at boot, so a unit run has none and the compiler would
    // return nothing for either agent. This stub is the smallest one that makes
    // a route binding compile, so the only reason the imported agent is missing
    // from the result below is the guard.
    registerConfiguredBindingConsumer({
      id: "a2a-refusal-test",
      supports: (binding) => (binding as { kind?: string }).kind === "route",
      buildTargetFactory: () => (() => null) as never,
    });
    // The compiled routing table must not be able to name a remote agent as a
    // local target: channel dispatch reads that table and asks no authority.
    channelPluginMocks.getChannelPlugin.mockReturnValue({
      id: "telegram",
      bindings: {
        compileConfiguredBinding: ({ conversationId }: { conversationId: string }) => ({
          channel: "telegram",
          accountId: "acct",
          conversationId,
        }),
        matchInboundConversation: () => null,
      },
    });
    const agents = [{ id: IMPORTED, runtime: { type: "a2a" } }, { id: LOCAL }];
    const cfg = {
      ...configWith(agents),
      bindings: [
        { kind: "route", agentId: IMPORTED, match: { channel: "telegram", peer: { id: "c1" } } },
        { kind: "route", agentId: LOCAL, match: { channel: "telegram", peer: { id: "c2" } } },
      ],
    } as unknown as PlayerOneConfig;

    const rules = primeCompiledBindingRegistry(cfg).rulesByChannel.get("telegram") ?? [];

    // Control: the LOCAL binding compiled, so a zero-rule result cannot pass
    // this case by accident.
    expect(rules.map((rule) => rule.binding.agentId)).toContain(LOCAL);
    expect(rules.map((rule) => rule.binding.agentId)).not.toContain(IMPORTED);
  });

  /**
   * The teammate tool's other three argument forms.
   *
   * `agentId` asks the same resolver earlier, above any local preparation,
   * which is where the architecture requires the branch to be. `sessionKey`,
   * `label` and a thread all resolve a key and arrive at this one check, and
   * before it they fell through to `isAuthorizedSessionAgent` and were told
   * `Unknown agent "<id>"` about an agent the roster plainly shows -- safe, and
   * the exact misleading sentence the early branch exists to avoid.
   */
  it("gives every teammate argument form the connection's real reason", async () => {
    const cfg = configWith([{ id: IMPORTED, runtime: { type: "a2a" } }, { id: LOCAL }]);
    const context = {
      cfg,
      requesterAgentId: LOCAL,
      requesterSessionKey: buildAgentMainSessionKey({ agentId: LOCAL }),
      loadSessionEntry: () => ({ cfg, entry: undefined, canonicalKey: "", storePath: "" }),
      restrictToSpawned: false,
      mainKey: "main",
      alias: "main",
      mainSessionKey: buildAgentMainSessionKey({ agentId: LOCAL }),
    } as unknown as AgentChatToolContext;

    const refused = await checkAgentChatTargetAccess({
      context,
      targetSessionKey: `agent:${IMPORTED}:main`,
    });

    expect(refused.ok).toBe(false);
    const error = refused.ok ? "" : refused.error;
    // No grant row here, so the reason is `unmapped` rather than
    // `no_transport`. Which reason it is depends on the connection's state;
    // that it is the CONNECTION's reason and not "unknown agent" is the rule.
    expect(error).toContain("remote agent");
    expect(error).not.toContain("Unknown agent");
    expect(error).not.toContain("oc_agents_list");

    // Control: a local target still reaches the ordinary checks, so a blanket
    // refusal could not pass the case above.
    const local = await checkAgentChatTargetAccess({ context, targetSessionKey: `agent:${LOCAL}:main` });
    expect(local.ok ? "" : local.error).not.toContain("remote agent");
  });
});
