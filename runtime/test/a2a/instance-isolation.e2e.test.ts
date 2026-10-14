/**
 * The A2A harness's foundation check: two Player One instances that share NOTHING.
 *
 * Every later sharing scenario reads its result against one instance and
 * asserts it is absent from the other, so all of them are worthless the moment
 * the pair quietly starts sharing a state dir, a config home, a workspaces root
 * or an auth boundary. This file is what fails first when that happens, and it
 * is deliberately about the roots rather than about A2A: it must keep biting
 * while sections 01 and 02 rewrite everything above it.
 *
 * Roots are read back through `src/canon/paths.ts`, never spelled here, because
 * a literal path proves isolation only on the layout it was written for. See
 * `player-one-instance.ts` for why each instance is a child process.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  playerOneWorkspaceDir,
  resolvePlayerOneAgentDir,
  resolvePlayerOneConfigHome,
  resolvePlayerOneConfigPath,
  resolvePlayerOneStateDir,
  resolvePlayerOneWorkspacesDir,
} from "../../src/canon/paths.js";
import { POSIX_PLAYER_ONE_TMP_DIR } from "../../src/infra/tmp-player-one-dir.js";
import { type PlayerOneInstancePair, startPlayerOneInstancePair, tryConnectWithToken } from "./player-one-instance.js";

const BOOT_TIMEOUT_MS = 240_000;
const CHECK_TIMEOUT_MS = 60_000;

type AgentsList = { agents?: Array<{ id?: string }> };

const exists = async (target: string): Promise<boolean> =>
  await fs
    .stat(target)
    .then(() => true)
    .catch(() => false);

describe("two isolated Player One instances", () => {
  let pair: PlayerOneInstancePair;

  beforeAll(async () => {
    pair = await startPlayerOneInstancePair();
  }, BOOT_TIMEOUT_MS);

  afterAll(async () => {
    await pair?.stop();
  }, 60_000);

  it("resolves a different state dir, config home and workspaces root for each", () => {
    const { alpha, beta } = pair;

    // The canon, asked about each instance's own environment, is the authority
    // on where that instance keeps things -- so ask it again here rather than
    // trusting what the fixture recorded.
    expect(resolvePlayerOneStateDir(alpha.env)).toBe(alpha.stateDir);
    expect(resolvePlayerOneStateDir(beta.env)).toBe(beta.stateDir);
    expect(resolvePlayerOneConfigHome(alpha.env)).toBe(alpha.configHome);
    expect(resolvePlayerOneConfigHome(beta.env)).toBe(beta.configHome);
    expect(resolvePlayerOneConfigPath(alpha.env)).toBe(alpha.configPath);
    expect(resolvePlayerOneConfigPath(beta.env)).toBe(beta.configPath);
    expect(resolvePlayerOneWorkspacesDir(alpha.env)).toBe(alpha.workspacesDir);
    expect(resolvePlayerOneWorkspacesDir(beta.env)).toBe(beta.workspacesDir);

    expect(alpha.stateDir).not.toBe(beta.stateDir);
    expect(alpha.configHome).not.toBe(beta.configHome);
    expect(alpha.configPath).not.toBe(beta.configPath);
    expect(alpha.workspacesDir).not.toBe(beta.workspacesDir);
    expect(alpha.port).not.toBe(beta.port);

    // Not merely different strings: neither instance's roots may sit inside the
    // other's, which is how a "unique subdirectory" refactor would still share.
    for (const root of [beta.stateDir, beta.configHome, beta.workspacesDir, beta.homeDir]) {
      expect(root.startsWith(alpha.homeDir)).toBe(false);
    }
    for (const root of [alpha.stateDir, alpha.configHome, alpha.workspacesDir, alpha.homeDir]) {
      expect(root.startsWith(beta.homeDir)).toBe(false);
    }

    // The state dir and the config home diverge, as they do on a k8s tenant.
    // If these ever coincide the pair stops testing the layout that breaks.
    expect(alpha.stateDir).not.toBe(alpha.configHome);
    expect(beta.stateDir).not.toBe(beta.configHome);
  });

  it("boots each instance on loopback with its own live config file", async () => {
    const { alpha, beta } = pair;
    for (const instance of [alpha, beta]) {
      expect(instance.httpUrl.startsWith("http://127.0.0.1:")).toBe(true);
      expect(await exists(instance.configPath)).toBe(true);
      const config = JSON.parse(await fs.readFile(instance.configPath, "utf8")) as {
        gateway?: { port?: number; auth?: { token?: string } };
      };
      expect(config.gateway?.port).toBe(instance.port);
      expect(config.gateway?.auth?.token).toBe(instance.gatewayToken);
      await expect(fetch(`${instance.httpUrl}/healthz`).then((r) => r.status)).resolves.toBe(200);
    }
    expect(alpha.gatewayToken).not.toBe(beta.gatewayToken);
    expect(alpha.hookToken).not.toBe(beta.hookToken);
  });

  it(
    "keeps an agent created on one instance out of the other's registry, state dir and workspaces",
    { timeout: CHECK_TIMEOUT_MS },
    async () => {
      const { alpha, beta } = pair;
      const agentId = `a2a-iso-${Date.now().toString(36)}`;

      const before = await beta.rpc<AgentsList>("agents.list");
      expect(before.agents?.map((agent) => agent.id)).not.toContain(agentId);

      await alpha.rpc("agents.create", { name: agentId, workspace: playerOneWorkspaceDir(agentId, alpha.env) });

      const onAlpha = await alpha.rpc<AgentsList>("agents.list");
      const onBeta = await beta.rpc<AgentsList>("agents.list");
      expect(onAlpha.agents?.map((agent) => agent.id)).toContain(agentId);
      expect(onBeta.agents?.map((agent) => agent.id)).not.toContain(agentId);

      // On disk, in both roots the canon owns: the registration under the state
      // dir and the workspace under the config home.
      expect(await exists(resolvePlayerOneAgentDir(agentId, alpha.env))).toBe(true);
      expect(await exists(resolvePlayerOneAgentDir(agentId, beta.env))).toBe(false);
      expect(await exists(playerOneWorkspaceDir(agentId, alpha.env))).toBe(true);
      expect(await exists(playerOneWorkspaceDir(agentId, beta.env))).toBe(false);

      // And in the config file each instance actually loads.
      const alphaConfig = await fs.readFile(alpha.configPath, "utf8");
      const betaConfig = await fs.readFile(beta.configPath, "utf8");
      expect(alphaConfig).toContain(agentId);
      expect(betaConfig).not.toContain(agentId);
    },
  );

  it(
    "answers only to its own auth, on the websocket and on the hook endpoint",
    { timeout: CHECK_TIMEOUT_MS },
    async () => {
      const { alpha, beta } = pair;

      // Positive control first: a refusal proves nothing if the door never opens.
      await expect(tryConnectWithToken(alpha, alpha.gatewayToken, "own-auth")).resolves.toMatchObject({
        accepted: true,
      });
      await expect(tryConnectWithToken(beta, beta.gatewayToken, "own-auth")).resolves.toMatchObject({
        accepted: true,
      });

      expect((await tryConnectWithToken(beta, alpha.gatewayToken)).accepted).toBe(false);
      expect((await tryConnectWithToken(alpha, beta.gatewayToken)).accepted).toBe(false);

      const wake = async (target: typeof alpha, token: string) =>
        (
          await fetch(`${target.httpUrl}/hooks/wake`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-player-one-token": token },
            body: JSON.stringify({ text: "cross-instance auth probe", mode: "now" }),
          })
        ).status;

      // Only the refusing direction: a hook that succeeds wakes an agent, which
      // is a scenario's business, not this file's.
      expect(await wake(beta, alpha.hookToken)).not.toBe(200);
      expect(await wake(alpha, beta.hookToken)).not.toBe(200);
    },
  );

  it("writes its gateway log to its own home, not the shared /tmp/player-one one", async () => {
    const { alpha, beta } = pair;
    expect(alpha.logPath).not.toBe(beta.logPath);
    for (const instance of [alpha, beta]) {
      expect(path.dirname(instance.logPath)).toBe(instance.homeDir);
      expect(path.dirname(instance.logPath)).not.toBe(POSIX_PLAYER_ONE_TMP_DIR);
      expect(await exists(instance.logPath)).toBe(true);
    }
  });
});
