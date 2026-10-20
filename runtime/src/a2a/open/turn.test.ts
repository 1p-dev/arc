/**
 * "Is this chat a conversation on a public link?", asked where a turn starts,
 * over the REAL store, and carried through the REAL tools phase and the ONE
 * decider to the list of tools the turn is built with.
 */

import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDefaultConfig } from "../../agents/prompt-config/config.js";
import { buildToolsPhaseResult } from "../../agents/prompt/tools-phase.js";
import { resolveSkillVisibility } from "../../agents/skills/visibility-resolve.js";
import {
  OPEN_TURN_NOT_SANDBOXED_ALLOW,
  OPEN_TURN_WITHHELD_TOOLS,
  resolveTurnAllowList,
  type ToolVisibilityTurnInputs,
} from "../../agents/tools/policy/turn-allow-list.js";
import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { a2aHostedSessionKey } from "../conversation/admission.js";
import { a2aContextKey } from "../conversation/correlation.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../conversation/return-route.js";
import { markA2aContextsRevoked, openA2aContext } from "../store/contexts.js";
import { createA2aGrant } from "../store/grants.js";
import { openTheLink, startOpenTestHarness, type OpenedLink, type OpenTestHarness } from "./open.test-helpers.js";
import { updateA2aOpenPublicationSettings } from "./store.js";
import { A2A_OPEN_WITHHELD_SKILL, a2aOpenTurnForceLoadedSkills, resolveA2aOpenTurn } from "./turn.js";
import { mintA2aOpenVisitorId } from "./visitor-ids.js";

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

/** A chat a PAIRED peer started: the control, because it is hosted and not open. */
async function pairedChat(): Promise<string> {
  const grant = await createA2aGrant({
    direction: A2A_INCOMING_GRANT_DIRECTION,
    granteePeerId: harness.selfPeerId,
    publicationId: harness.publicationId,
    state: "active",
  });
  return await hostedChat(grant.grantId);
}

beforeEach(async () => {
  harness = await startOpenTestHarness({ prefix: "a2a-open-turn-" });
  link = await openTheLink(harness);
});

afterEach(() => {
  harness.dispose();
});

describe("which chats are a public link's", () => {
  it("answers for a visitor's chat, and not for a paired peer's or an ordinary one", async () => {
    expect(resolveA2aOpenTurn(await hostedChat(link.grantId))).toEqual({ restoreWithheldTools: false });
    // THE CONTROLS. A paired peer's hosted chat has the same key shape and
    // reaches the store; an ordinary chat never does.
    expect(resolveA2aOpenTurn(await pairedChat())).toBeNull();
    expect(resolveA2aOpenTurn(`agent:${harness.agentId}:main`)).toBeNull();
    expect(resolveA2aOpenTurn(undefined)).toBeNull();
  });

  it("reads the publication's switch", async () => {
    const chat = await hostedChat(link.grantId);
    await updateA2aOpenPublicationSettings({
      publicationId: harness.publicationId,
      patch: { restoreWithheldTools: true },
    });
    expect(resolveA2aOpenTurn(chat)).toEqual({ restoreWithheldTools: true });
  });

  it("still answers for a conversation that has ENDED, because a queued turn outlives its link", async () => {
    const chat = await hostedChat(link.grantId);
    await markA2aContextsRevoked(link.grantId);
    expect(resolveA2aOpenTurn(chat)).toEqual({ restoreWithheldTools: false });
  });

  it("fails towards the public when the store will not read", async () => {
    const chat = await hostedChat(link.grantId);
    // A directory is not a database: every read throws from here on.
    setPlayerOneDbPathForTests(harness.env.directory);
    expect(() => getPlayerOneDb().prepare("SELECT 1").get()).toThrow();
    expect(resolveA2aOpenTurn(chat)).toEqual({ restoreWithheldTools: false });
    // And a chat that is not shaped like a hosted one never asked the store.
    expect(resolveA2aOpenTurn(`agent:${harness.agentId}:main`)).toBeNull();
  });
});

describe("the prompt agrees with the tool list", () => {
  const FORCE_LOADED = ["sandbox-agent-core", A2A_OPEN_WITHHELD_SKILL];

  it("drops sandbox-remember from a public link's turn, and only from that", () => {
    expect(a2aOpenTurnForceLoadedSkills({ restoreWithheldTools: false }, FORCE_LOADED)).toEqual(["sandbox-agent-core"]);
    // The skill tells the model to call `suggestion_record`. With the switch on
    // the tool is there, so the skill is too; and an ordinary chat is untouched.
    expect(a2aOpenTurnForceLoadedSkills({ restoreWithheldTools: true }, FORCE_LOADED)).toEqual(FORCE_LOADED);
    expect(a2aOpenTurnForceLoadedSkills(null, FORCE_LOADED)).toEqual(FORCE_LOADED);
  });

  it("through the real skill resolver: the same jailed agent, with and without a visitor on the other end", async () => {
    const workspaceDir = path.join(harness.env.directory, "workspace-shopbot");
    // The two skills a jailed agent force-loads, where the resolver looks first.
    for (const name of ["sandbox-agent-core", A2A_OPEN_WITHHELD_SKILL]) {
      fs.mkdirSync(path.join(workspaceDir, "skills", name), { recursive: true });
      fs.writeFileSync(
        path.join(workspaceDir, "skills", name, "SKILL.md"),
        `---\nname: ${name}\ndescription: a fixture of ${name}\n---\n\nFixture body of ${name}.\n`,
      );
    }
    const config = getDefaultConfig("sandbox");
    const namesFor = async (sessionKey: string): Promise<string[]> =>
      (await resolveSkillVisibility(config, harness.agentId, sessionKey, workspaceDir)).forceLoaded.map(
        (skill) => skill.name,
      );

    // THE CONTROL: the skill really is force-loaded for this agent elsewhere.
    expect(await namesFor(`agent:${harness.agentId}:main`)).toContain(A2A_OPEN_WITHHELD_SKILL);
    const visitor = await namesFor(await hostedChat(link.grantId));
    expect(visitor).toContain("sandbox-agent-core");
    expect(visitor).not.toContain(A2A_OPEN_WITHHELD_SKILL);
  });
});

describe("through the real tools phase to the turn's own list", () => {
  async function toolsFor(sessionKey: string): Promise<{ inputs?: ToolVisibilityTurnInputs; allow: string[] }> {
    const workspaceDir = path.join(harness.env.directory, "workspace-shopbot");
    fs.mkdirSync(workspaceDir, { recursive: true });
    const result = (await buildToolsPhaseResult({
      agentId: harness.agentId,
      sessionKey,
      runtimeConfig: { agents: { list: [{ id: harness.agentId, sandbox: { mode: "all" } }] } },
      ctx: { workspaceDir },
    })) as { toolVisibilityInputs?: ToolVisibilityTurnInputs; tools?: { allow?: string[] } };
    return {
      ...(result.toolVisibilityInputs ? { inputs: result.toolVisibilityInputs } : {}),
      allow: result.toolVisibilityInputs
        ? resolveTurnAllowList(result.toolVisibilityInputs)
        : (result.tools?.allow ?? []),
    };
  }

  it("withholds the withheld tools from a visitor's turn and from no other turn of the same agent", async () => {
    const ordinary = await toolsFor(`agent:${harness.agentId}:main`);
    // THE CONTROL: the jail floor is really there to be withheld.
    expect(ordinary.inputs?.openTurn).toBeUndefined();
    expect(ordinary.allow).toEqual(expect.arrayContaining(["todo", "ui_show", "suggestion_record"]));

    const visitor = await toolsFor(await hostedChat(link.grantId));
    expect(visitor.inputs?.openTurn).toEqual({ restoreWithheldTools: false });
    expect(visitor.allow).toEqual(expect.arrayContaining(["read", "sandbox_search"]));
    for (const name of OPEN_TURN_WITHHELD_TOOLS) {
      expect(visitor.allow, `${name} in a visitor's turn`).not.toContain(name);
    }
  });

  it("gives a visitor's turn no tool at all when the tools phase itself FAILS, and leaves an ordinary chat as it was", async () => {
    // `ctx` is read inside the phase's `try`, so a missing one is a failure of
    // the phase and not of this test's setup. The phase used to answer `{}` to
    // any failure, which at the attempt site means NO FILTER: the whole jail
    // floor, ui_show and suggestion_record included, for a stranger's turn.
    const failing = async (sessionKey: string) =>
      (await buildToolsPhaseResult({
        agentId: harness.agentId,
        sessionKey,
        runtimeConfig: {},
        ctx: undefined,
      })) as { toolVisibilityInputs?: unknown; tools?: { allow?: string[] } };

    const visitor = await failing(await hostedChat(link.grantId));
    expect(visitor.toolVisibilityInputs).toBeUndefined();
    expect(visitor.tools?.allow).toEqual([...OPEN_TURN_NOT_SANDBOXED_ALLOW]);
    // THE CONTROL: the same failure on an ordinary chat is what it always was.
    expect(await failing(`agent:${harness.agentId}:main`)).toEqual({});
  });

  it("gives a visitor's turn no tool at all once the agent has left the jail (asked again where the turn starts)", async () => {
    const chat = await hostedChat(link.grantId);
    harness.unjail();
    const visitor = await toolsFor(chat);
    expect(visitor.inputs?.isSandbox).toBe(false);
    expect(visitor.allow).toEqual([...OPEN_TURN_NOT_SANDBOXED_ALLOW]);
  });
});
