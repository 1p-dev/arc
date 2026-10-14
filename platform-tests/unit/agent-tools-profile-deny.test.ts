/**
 * #729: a tool the Player One PROFILE grants must be deniable through the operator UI.
 *
 * The gateway was never the problem, and the cases below say so twice: the
 * dispatch filter drops any name the agent policy denies, profile-granted or
 * not, and three of these cases passed before a line of the fix was written.
 *
 * Nor were the six names #729 lists the ones the picker could not reach. They
 * are all in the worker, coder, coordinator and main templates (TOOLS_CODING
 * inside TOOLS_ANY_ACTIVE), and a case below pins that. The tools the deny
 * picker genuinely could not offer are the CORE ones the profile grants and no
 * template names -- thirteen for a coding agent, sixteen for a `full` one --
 * because the picker's candidate set was the group template alone.
 *
 * Two things are pinned here and must stay pinned together:
 *  - `agent.tools.catalogue` advertises each profile's core-tool grant, and
 *    that advertisement AGREES with what the dispatch filter allows. A UI
 *    guessing from a drifted list is the bug over again.
 *  - a profile-granted name in `deny` is not offered, and a control without
 *    the deny proves the same name would otherwise arrive.
 */
import { describe, expect, it, vi } from "vitest";

import { resolveEffectiveToolPolicy } from "../../runtime/src/agents/pi-tools.policy.js";
import { createStubTool } from "../../runtime/src/agents/test-helpers/pi-tool-stubs.js";
import {
  listCoreToolIdsGrantedByProfile,
  listToolProfileGrants,
} from "../../runtime/src/agents/tool-catalog.js";
import {
  applyToolPolicyPipeline,
  buildDefaultToolPolicyPipelineSteps,
} from "../../runtime/src/agents/tool-policy-pipeline.js";
import { mergeAlsoAllowPolicy, resolveToolProfilePolicy } from "../../runtime/src/agents/tool-policy.js";
import { getGroupTemplate } from "../../runtime/src/agents/tools/policy/agent-groups.js";
import { registerAgentToolsRpc } from "../../runtime/src/agents/tools/rpc.js";
import type { PlayerOneConfig } from "../../runtime/src/config/config.js";

type CatalogueProfile = { id: string; label: string; tools: string[] };
type CataloguePayload = {
  groups: Array<{ id: string; template: { profile?: string; alsoAllow?: string[] } }>;
  profiles: CatalogueProfile[];
  tools: Array<{ name: string }>;
};

function readCatalogue(): CataloguePayload {
  const handlers = new Map<string, (ctx: { params: Record<string, unknown>; respond: (ok: boolean, payload?: unknown) => void }) => unknown>();
  registerAgentToolsRpc({
    registerGatewayMethod: (name, handler) => handlers.set(name, handler),
    logger: { info: vi.fn(), warn: vi.fn() },
  });
  let payload: unknown;
  handlers.get("agent.tools.catalogue")?.({
    params: {},
    respond: (ok, body) => {
      expect(ok).toBe(true);
      payload = body;
    },
  });
  return payload as CataloguePayload;
}

/**
 * The dispatch-side question, asked the way `createPlayerOneCodingTools` asks it:
 * resolve the agent's effective policy out of the config, build the same
 * pipeline steps, run the same filter. Anything narrower would pin a
 * reimplementation rather than the code an agent's turn actually runs.
 */
function toolsOfferedToAgent(config: PlayerOneConfig, agentId: string, names: string[]): string[] {
  const {
    globalPolicy,
    globalProviderPolicy,
    agentPolicy,
    agentProviderPolicy,
    profile,
    providerProfile,
    profileAlsoAllow,
    providerProfileAlsoAllow,
  } = resolveEffectiveToolPolicy({ config, agentId });
  const steps = buildDefaultToolPolicyPipelineSteps({
    profilePolicy: mergeAlsoAllowPolicy(resolveToolProfilePolicy(profile), profileAlsoAllow),
    profile,
    providerProfilePolicy: mergeAlsoAllowPolicy(resolveToolProfilePolicy(providerProfile), providerProfileAlsoAllow),
    providerProfile,
    globalPolicy,
    globalProviderPolicy,
    agentPolicy,
    agentProviderPolicy,
    agentId,
  });
  const filtered = applyToolPolicyPipeline({
    tools: names.map((name) => createStubTool(name)),
    toolMeta: () => undefined,
    warn: () => {},
    steps,
    registeredToolNames: () => names,
  });
  return filtered.map((tool) => tool.name);
}

function codingAgentConfig(tools: Record<string, unknown>): PlayerOneConfig {
  return { agents: { list: [{ id: "scout", tools }] } } as unknown as PlayerOneConfig;
}

describe("agent.tools.catalogue advertises the profile's tool grant (#729)", () => {
  it("carries one entry per shipped profile", () => {
    const catalogue = readCatalogue();
    expect(catalogue.profiles.map((p) => p.id)).toEqual(["minimal", "coding", "messaging", "full"]);
  });

  it("names the core tools the coding profile grants", () => {
    const coding = readCatalogue().profiles.find((p) => p.id === "coding");
    expect(coding?.tools).toEqual(expect.arrayContaining(["exec", "edit", "write", "image_generate"]));
  });

  it("CORRECTION to #729's triage: exec and friends ARE in the group templates", () => {
    // The six names the reporter listed (exec, edit, write, oc_vault, hosting,
    // image_generate) all reach a worker through TOOLS_ANY_ACTIVE, which
    // spreads TOOLS_CODING. The deny picker could always tick them, and this
    // pins that so the fix below is not credited with something it did not
    // cause. If this ever goes red, the template lost a name and the picker's
    // behaviour for it changes with it.
    const template = getGroupTemplate("worker");
    const names = [...(template.allow ?? []), ...(template.alsoAllow ?? [])];
    expect(names).toEqual(
      expect.arrayContaining(["exec", "edit", "write", "oc_vault", "hosting", "image_generate"]),
    );
  });

  it("names the core tools NO group template carries -- the real gap", () => {
    // These are what the deny picker could not offer: in the profile, in no
    // template. Thirteen for a coding agent; a `full` agent has more.
    const template = getGroupTemplate("worker");
    const templateNames = new Set([...(template.allow ?? []), ...(template.alsoAllow ?? [])]);
    const gap = listCoreToolIdsGrantedByProfile("coding").filter((id) => !templateNames.has(id));
    expect(gap).toEqual(
      expect.arrayContaining(["memory_search", "sessions_send", "subagents", "cron", "webhook", "image"]),
    );
    // Advertised by the catalogue, so the picker can now reach every one.
    const coding = readCatalogue().profiles.find((p) => p.id === "coding");
    expect(coding?.tools).toEqual(expect.arrayContaining(gap));
  });

  it("reads `full` as the whole core surface, not the empty list", () => {
    // `CORE_TOOL_PROFILES.full` is `{}` -- no ceiling -- and no core tool
    // definition lists "full" among its profiles. Reading the definitions
    // naively says a Main agent has no profile tools, which is the opposite
    // of the truth.
    const full = listCoreToolIdsGrantedByProfile("full");
    const coding = listCoreToolIdsGrantedByProfile("coding");
    expect(full.length).toBeGreaterThan(coding.length);
    expect(full).toEqual(expect.arrayContaining(coding));
  });

  it("returns nothing for a profile name the runtime does not know", () => {
    expect(listCoreToolIdsGrantedByProfile("coder")).toEqual([]);
    expect(listCoreToolIdsGrantedByProfile("")).toEqual([]);
  });

  it("agrees with the policy filter about every advertised name", () => {
    // The guard against the UI drifting from the runtime: what the catalogue
    // says a profile grants is exactly what the profile policy allows.
    for (const advertised of listToolProfileGrants()) {
      const policy = resolveToolProfilePolicy(advertised.id);
      for (const name of advertised.tools) {
        const offered = toolsOfferedToAgent(
          codingAgentConfig({ profile: advertised.id }),
          "scout",
          [name],
        );
        expect(
          offered,
          `${advertised.id} advertises ${name}; policy ${JSON.stringify(policy)} disagrees`,
        ).toEqual([name]);
      }
    }
  });
});

describe("a profile-granted tool in deny is not offered (#729)", () => {
  const WORKERISH_ALSO_ALLOW = ["teammate", "tools_load", "hosting", "oc_vault"];

  it("control: a coding-profile agent is offered exec with no deny", () => {
    const offered = toolsOfferedToAgent(
      codingAgentConfig({ profile: "coding", alsoAllow: WORKERISH_ALSO_ALLOW }),
      "scout",
      ["exec", "edit", "write", "image_generate", "read"],
    );
    expect(offered).toEqual(["exec", "edit", "write", "image_generate", "read"]);
  });

  it("drops every name the operator denied, profile-granted or not", () => {
    const offered = toolsOfferedToAgent(
      codingAgentConfig({
        profile: "coding",
        alsoAllow: WORKERISH_ALSO_ALLOW,
        deny: ["exec", "edit", "write", "image_generate", "oc_vault", "hosting"],
      }),
      "scout",
      ["exec", "edit", "write", "image_generate", "oc_vault", "hosting", "read"],
    );
    expect(offered).toEqual(["read"]);
  });

  it("deny beats alsoAllow for the same name", () => {
    // Characterisation, not a preference: `resolveTools` filters a name out of
    // alsoAllow when it is also denied, and the dispatch filter denies before
    // it allows. Any UI preview that shows such a name as allowed is lying
    // about what the save produces.
    const offered = toolsOfferedToAgent(
      codingAgentConfig({ profile: "coding", alsoAllow: ["exec"], deny: ["exec"] }),
      "scout",
      ["exec", "read"],
    );
    expect(offered).toEqual(["read"]);
  });
});
