/**
 * The tools a jailed agent's run is BUILT with leave out what the operator
 * ruled off the jail on 2026-10-20.
 *
 * Built, not listed: the run gets what `createPlayerOneCodingTools` constructs
 * from the agent's provisioned config, through the policy pipeline, and that is
 * what the model can call whatever a turn's allow list says. The plugin layer
 * is replaced by stubs under the real names, because the tools registered
 * there (`operator_notify`, `onboarding_complete`, `suggestion_record`) would
 * otherwise be absent from a unit build and every assertion below would pass
 * for the wrong reason. `timer` is a core tool and is built for real.
 *
 * Two runs, because the jail has two ways in: a run with its sandbox context
 * (the jail policy step applies), and a jailed agent's run that arrived
 * without one (only the agent's own config and the required-tools floor
 * apply, which is where `operator_notify` used to get through).
 */
import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { createPlayerOneCodingTools } from "../pi-tools.js";
import { resolveAgentTools } from "../registry/provision-tool-policy.js";
import type { SandboxDockerConfig } from "./types.docker.js";

/** What the operator ruled a jailed agent does not have (2026-10-20). */
const RULED_OFF_THE_JAIL = ["operator_notify", "timer", "onboarding_complete"];

const { pluginStubs } = vi.hoisted(() => {
  // Every name the plugin layer registers that a jailed agent has ever been
  // offered. A name the core already built is skipped, as the real resolver
  // skips it.
  const names = [
    "operator_notify",
    "onboarding_complete",
    "suggestion_record",
    "ui_show",
    "todo",
    "oc_context_usage",
    "team_chat_display",
    "sandbox_search",
    "sandbox_skills_load",
    "sandbox_memory_search",
    "sandbox_search_get_file",
  ];
  return {
    pluginStubs: (existing: ReadonlySet<string> | undefined) =>
      names
        .filter((name) => !existing?.has(name))
        .map((name) => ({
          name,
          label: name,
          description: `${name} stub`,
          parameters: { type: "object", properties: {} },
          execute: async () => ({ content: [] }),
        })),
  };
});

vi.mock("../../plugins/tools.js", () => ({
  resolvePluginTools: (params: { existingToolNames?: ReadonlySet<string> }) => pluginStubs(params.existingToolNames),
  getPluginToolMeta: () => undefined,
}));
vi.mock("../tools/image-tool.js", () => ({ createImageTool: () => null }));
vi.mock("../tools/web-tools.js", () => ({ createWebSearchTool: () => null, createWebFetchTool: () => null }));

const AGENT_ID = "jailbot";
const SESSION_KEY = `agent:${AGENT_ID}:telegram:direct:4711`;

function provisionedConfig(): PlayerOneConfig {
  return {
    agents: {
      list: [
        {
          id: AGENT_ID,
          sandbox: { mode: "all", scope: "agent" },
          tools: resolveAgentTools(AGENT_ID, "worker", false, true),
        },
      ],
    },
  } as PlayerOneConfig;
}

function sandboxContext(config: PlayerOneConfig) {
  const jail = config.agents?.list?.[0]?.tools?.sandbox?.tools ?? {};
  return {
    enabled: true,
    backendId: "docker" as const,
    sessionKey: SESSION_KEY,
    workspaceDir: "/tmp/jailbot-sandbox",
    agentWorkspaceDir: "/tmp/jailbot-workspace",
    workspaceAccess: "none" as const,
    runtimeId: "jailbot-test",
    runtimeLabel: "jailbot-test",
    containerName: "jailbot-test",
    containerWorkdir: "/workspace",
    docker: {
      image: "test-image",
      containerPrefix: "test-",
      workdir: "/workspace",
      readOnlyRoot: true,
      tmpfs: [],
      network: "none",
      capDrop: [],
    } satisfies SandboxDockerConfig,
    tools: { allow: jail.allow ?? [], deny: jail.deny ?? [] },
    fsBridge: {
      resolvePath: () => ({ hostPath: "/tmp/jailbot-sandbox", relativePath: "", containerPath: "/workspace" }),
      readFile: async () => Buffer.from(""),
      writeFile: async () => {},
      mkdirp: async () => {},
      remove: async () => {},
      rename: async () => {},
      stat: async () => null,
    },
    browserAllowHostControl: false,
  };
}

function builtNames(params: { withSandboxContext: boolean; senderIsOwner: boolean }): string[] {
  const config = provisionedConfig();
  return createPlayerOneCodingTools({
    config,
    sessionKey: SESSION_KEY,
    workspaceDir: "/tmp/jailbot-workspace",
    agentDir: "/tmp/jailbot-agent",
    senderIsOwner: params.senderIsOwner,
    ...(params.withSandboxContext ? { sandbox: sandboxContext(config) } : {}),
  }).map((tool) => tool.name);
}

describe("a jailed agent's built tools", () => {
  for (const withSandboxContext of [true, false]) {
    for (const senderIsOwner of [false, true]) {
      const label = `${withSandboxContext ? "with" : "without"} its sandbox context, ${senderIsOwner ? "the operator" : "a stranger"} driving`;

      it(`hold none of the names ruled off the jail (${label})`, () => {
        const names = builtNames({ withSandboxContext, senderIsOwner });
        // THE CONTROL: the floor really is built, so an empty build cannot pass.
        expect(names).toContain("read");
        expect(names).toContain("suggestion_record");
        for (const name of RULED_OFF_THE_JAIL) {
          expect(names, `${name} built for a jailed agent`).not.toContain(name);
        }
      });
    }
  }
});

describe("a jailed agent's provisioned config", () => {
  it("names none of them in either allow list, and denies them in the jail", () => {
    const tools = resolveAgentTools(AGENT_ID, "worker", false, true);
    for (const name of RULED_OFF_THE_JAIL) {
      expect(tools.allow ?? [], `${name} in the top-level allow`).not.toContain(name);
      expect(tools.sandbox?.tools?.allow ?? [], `${name} in the jail allow`).not.toContain(name);
      expect(tools.sandbox?.tools?.deny ?? [], `${name} not denied in the jail`).toContain(name);
    }
  });
});
