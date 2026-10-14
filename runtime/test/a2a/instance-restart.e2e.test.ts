/**
 * An instance goes away and comes back, and the other one does not notice.
 *
 * Section 07 chunk A needs both instances restarted mid-scenario, and every
 * durability claim A2A sharing makes -- a grant that outlives a redeploy, a
 * conversation that resumes -- is worth nothing if the harness cannot restart
 * an instance onto the state it already wrote. This file is that hook and its
 * proof.
 *
 * It restarts once, in `beforeAll`, and asserts about the aftermath: a restart
 * costs a boot, and four tests do not need four of them.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { playerOneWorkspaceDir, resolvePlayerOneAgentDir } from "../../src/canon/paths.js";
import { type PlayerOneInstancePair, startPlayerOneInstancePair } from "./player-one-instance.js";

const BOOT_AND_RESTART_TIMEOUT_MS = 300_000;

type AgentsList = { agents?: Array<{ id?: string }> };
type CreatedSession = { key: string; sessionId: string };

const exists = async (target: string): Promise<boolean> =>
  await fs
    .stat(target)
    .then(() => true)
    .catch(() => false);

const transcriptsOf = async (agentDir: string): Promise<string[]> =>
  (await fs.readdir(path.join(agentDir, "sessions")).catch(() => [] as string[])).sort();

describe("restarting one instance of a pair", () => {
  let pair: PlayerOneInstancePair;
  let agentId: string;
  let session: CreatedSession;
  let transcriptsBefore: string[];
  let alphaPidBefore: number | undefined;
  let betaPidBefore: number | undefined;

  beforeAll(async () => {
    pair = await startPlayerOneInstancePair({ names: ["restart-alpha", "restart-beta"] });
    const { alpha, beta } = pair;

    agentId = `a2a-restart-${Date.now().toString(36)}`;
    await alpha.rpc("agents.create", { name: agentId, workspace: playerOneWorkspaceDir(agentId, alpha.env) });
    // `runStarted: false`, so this writes a session and its transcript without
    // asking a model for anything.
    session = await alpha.rpc<CreatedSession>("sessions.create", { agentId });
    transcriptsBefore = await transcriptsOf(resolvePlayerOneAgentDir(agentId, alpha.env));

    alphaPidBefore = alpha.child.pid;
    betaPidBefore = beta.child.pid;
    await alpha.restart();
  }, BOOT_AND_RESTART_TIMEOUT_MS);

  afterAll(async () => {
    await pair?.stop();
  }, 60_000);

  it("comes back as a new process on the same port, ready to serve", async () => {
    const { alpha } = pair;
    expect(alpha.child.pid).toBeDefined();
    expect(alpha.child.pid).not.toBe(alphaPidBefore);
    expect(alpha.child.exitCode).toBeNull();
    await expect(fetch(`${alpha.httpUrl}/healthz`).then((r) => r.status)).resolves.toBe(200);
  });

  it("still has the agent created before the restart, in the registry and both canon roots", async () => {
    const { alpha } = pair;
    const listed = await alpha.rpc<AgentsList>("agents.list");
    expect(listed.agents?.map((agent) => agent.id)).toContain(agentId);
    expect(await fs.readFile(alpha.configPath, "utf8")).toContain(agentId);
    expect(await exists(resolvePlayerOneAgentDir(agentId, alpha.env))).toBe(true);
    expect(await exists(playerOneWorkspaceDir(agentId, alpha.env))).toBe(true);
  });

  it("still has the transcript the session wrote before the restart", async () => {
    const { alpha } = pair;
    expect(session.sessionId).toBeTruthy();
    expect(transcriptsBefore.length).toBeGreaterThan(0);
    expect(await transcriptsOf(resolvePlayerOneAgentDir(agentId, alpha.env))).toEqual(transcriptsBefore);
    // Deliberately no assertion on `sessions.list`: it counts the session before
    // the restart and not after, and that is THIS HARNESS, not the product.
    // `config/sessions/sessions-db.ts:114-122` returns `":memory:"` for the
    // session store whenever `VITEST` is set, and the child is given `VITEST=1`
    // because `canon/test-gateway-mode.ts` only grants the minimal boot to a
    // process that looks like a test run. So the store dies with the process
    // while the transcript above, being a file, does not. A scenario that needs
    // a durable session store across a restart has to boot these instances with
    // `PLAYER_ONE_TEST_MINIMAL_GATEWAY: "0"` and pay for a full boot.
  });

  it("leaves the other instance of the pair running and unaware", async () => {
    const { alpha, beta } = pair;
    expect(beta.child.pid).toBe(betaPidBefore);
    expect(beta.child.exitCode).toBeNull();
    await expect(fetch(`${beta.httpUrl}/healthz`).then((r) => r.status)).resolves.toBe(200);

    // Still answering on its own auth, and still knowing nothing about the
    // agent its neighbour created and kept through a restart.
    const listed = await beta.rpc<AgentsList>("agents.list");
    expect(listed.agents?.map((agent) => agent.id)).not.toContain(agentId);
    expect(await exists(resolvePlayerOneAgentDir(agentId, beta.env))).toBe(false);
    expect(beta.port).not.toBe(alpha.port);
  });
});
