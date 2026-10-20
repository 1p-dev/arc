/**
 * Every route a public visitor reaches a jailed agent by leaves out what the
 * operator ruled off the jail on 2026-10-20, through the REAL tools phase and
 * the ONE decider, over a real store.
 *
 * The routes are the chats a jailed agent's turns run in: a channel visitor's
 * chat, a public link's visitor chat, a chat a paired instance opened, and a
 * caller's chat on a phone line. Each is asked twice: with the agent as it is
 * provisioned now, and with the lists an agent persisted BEFORE the ruling
 * (its jail allowlist, its top-level allow and its prompt-config all still
 * naming the tools), because a stale list is exactly what the turn reads until
 * the boot sweep rewrites it, and a hand-edited one is never rewritten at all.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { a2aHostedSessionKey } from "../../a2a/conversation/admission.js";
import { a2aContextKey } from "../../a2a/conversation/correlation.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../../a2a/conversation/return-route.js";
import { openTheLink, startOpenTestHarness, type OpenTestHarness } from "../../a2a/open/open.test-helpers.js";
import { updateA2aOpenPublicationSettings } from "../../a2a/open/store.js";
import { mintA2aOpenVisitorId } from "../../a2a/open/visitor-ids.js";
import { openA2aContext } from "../../a2a/store/contexts.js";
import { createA2aGrant } from "../../a2a/store/grants.js";
import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { buildCallerChatSessionKey } from "../../voice/telephony/caller-chat.js";
import { PROMPT_CONFIG_FILENAME } from "../prompt-config/config.js";
import { buildToolsPhaseResult } from "../prompt/tools-phase.js";
import { resolveAgentTools } from "../registry/provision-tool-policy.js";
import { resolveTurnToolDispatch, type ToolVisibilityTurnInputs } from "../tools/policy/turn-allow-list.js";

/** What the operator ruled a jailed agent does not have (2026-10-20). */
const RULED_OFF_THE_JAIL = ["operator_notify", "timer", "onboarding_complete"];

/** The jail floor as it stood before the ruling, as an agent persisted it then. */
const FLOOR_BEFORE_THE_RULING = [
  "read",
  "summarise_file",
  "timer",
  "todo",
  "oc_context_usage",
  "ui_show",
  "operator_notify",
  "onboarding_complete",
  "suggestion_record",
  "sandbox_search",
  "sandbox_skills_load",
  "sandbox_memory_search",
  "sandbox_search_get_file",
  "call_say",
  "remote_send",
  "team_chat_display",
];

let harness: OpenTestHarness;
let grantId: string;

beforeEach(async () => {
  harness = await startOpenTestHarness({ prefix: "jailed-turn-allow-" });
  grantId = (await openTheLink(harness)).grantId;
  // The publication's switch ON: the widest a public link's turn can be, so
  // the link is asked about the floor itself and not only about the withheld
  // list that already kept some of these names off it.
  await updateA2aOpenPublicationSettings({
    publicationId: harness.publicationId,
    patch: { restoreWithheldTools: true },
  });
});

afterEach(() => {
  harness.dispose();
});

async function hostedChat(grant: string): Promise<string> {
  const peerContextId = mintA2aOpenVisitorId().storedId;
  const localSessionKey = a2aHostedSessionKey({
    localAgentId: harness.agentId,
    contextKey: a2aContextKey(grant, peerContextId),
  });
  await openA2aContext({
    grantId: grant,
    role: "server",
    peerContextId,
    localSessionKey,
    localAgentId: harness.agentId,
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
  });
  return localSessionKey;
}

async function routes(): Promise<Record<string, string>> {
  const paired = await createA2aGrant({
    direction: A2A_INCOMING_GRANT_DIRECTION,
    granteePeerId: harness.selfPeerId,
    publicationId: harness.publicationId,
    state: "active",
  });
  return {
    channel: `agent:${harness.agentId}:telegram:direct:4711`,
    "public link": await hostedChat(grantId),
    "paired chat": await hostedChat(paired.grantId),
    phone: buildCallerChatSessionKey({ agentId: harness.agentId, lineId: "line-1", callerNumber: "+15550100" }),
  };
}

type AgentShape = "provisioned now" | "persisted before the ruling";

function agentEntry(shape: AgentShape): Record<string, unknown> {
  const sandbox = { mode: "all" };
  if (shape === "provisioned now") {
    return { id: harness.agentId, sandbox, tools: resolveAgentTools(harness.agentId, "worker", false, true) };
  }
  return {
    id: harness.agentId,
    sandbox,
    tools: { allow: FLOOR_BEFORE_THE_RULING, sandbox: { tools: { allow: FLOOR_BEFORE_THE_RULING, deny: [] } } },
  };
}

async function turnFor(shape: AgentShape, sessionKey: string) {
  const entry = agentEntry(shape);
  harness.register([entry]);
  const workspaceDir = path.join(harness.env.directory, `workspace-${shape === "provisioned now" ? "now" : "stale"}`);
  fs.mkdirSync(workspaceDir, { recursive: true });
  if (shape === "persisted before the ruling") {
    fs.writeFileSync(
      path.join(workspaceDir, PROMPT_CONFIG_FILENAME),
      JSON.stringify({ version: 2, tools: { forceLoaded: FLOOR_BEFORE_THE_RULING, hinted: [] } }),
    );
  }
  const result = (await buildToolsPhaseResult({
    agentId: harness.agentId,
    sessionKey,
    runtimeConfig: { agents: { list: [entry] } },
    ctx: { workspaceDir },
  })) as { toolVisibilityInputs?: ToolVisibilityTurnInputs; tools?: { allow?: string[] } };
  const inputs = result.toolVisibilityInputs;
  if (!inputs) {
    throw new Error(`the tools phase gathered nothing for ${sessionKey}`);
  }
  return { inputs, ...resolveTurnToolDispatch(inputs) };
}

describe("a jailed agent's turn on every route", () => {
  for (const shape of ["provisioned now", "persisted before the ruling"] as const) {
    it(`offers and dispatches none of the names ruled off the jail (agent ${shape})`, async () => {
      for (const [route, sessionKey] of Object.entries(await routes())) {
        const turn = await turnFor(shape, sessionKey);
        // THE CONTROL: this is a jailed turn with a real floor on it.
        expect(turn.inputs.isSandbox, `${route} is not a jailed turn`).toBe(true);
        expect(turn.kernel, `${route} offers nothing`).toContain("read");
        for (const name of RULED_OFF_THE_JAIL) {
          expect(turn.kernel, `${name} offered on the ${route} route`).not.toContain(name);
          expect(turn.dispatchable, `${name} dispatchable on the ${route} route`).not.toContain(name);
        }
      }
    });
  }
});
