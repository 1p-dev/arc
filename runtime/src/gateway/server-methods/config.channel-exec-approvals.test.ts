/**
 * Agents never change permissions (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, section 9). On mai, 2026-09-27, the main agent
 * config.patch-ed `channels.telegram.accounts.main.execApprovals` on, which
 * started an approval client that crashed the Telegram channel. An agent's
 * config write that changes a channel's exec-approval settings is refused; the
 * operator's goes through.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withEnvAsync } from "../../test-utils/env.js";

// The real module's other exports stay as they are: a module that config.js loads, however indirectly, can read any
// of them at load (auth-profiles/symlinks.ts reads resolveAgentDir), and a hand list broke this file before any test ran.
vi.mock("../../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-scope.js")>()),
  resolveAgentWorkspaceDir: () => "/tmp/workspace",
  resolveDefaultAgentId: () => "main",
}));
vi.mock("../../agents/reserved-agent-policy.js", () => ({ changesReservedEngramAgent: () => false }));
vi.mock("../../channels/plugins/index.js", () => ({ listChannelPlugins: () => [] }));
vi.mock("../../plugins/loader.js", () => ({ loadPlayerOnePlugins: () => ({ plugins: [] }) }));
vi.mock("../../infra/restart.js", () => ({ scheduleGatewaySigusr1Restart: vi.fn(() => ({ scheduled: false })) }));

import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  readConfigFileSnapshot,
  resolveConfigSnapshotHash,
} from "../../config/config.js";
import { clearConfigSnapshotCache } from "../../config/io.js";
import { configHandlers } from "./config.js";
import type { GatewayClient } from "./types.js";

type Method = "config.set" | "config.patch" | "config.apply";
type Captured = { ok: boolean; error?: { message?: string } };

const clientInfo = (id: string, displayName?: string) => ({
  id,
  displayName,
  version: "test",
  platform: "linux",
  mode: "backend",
});

/** An agent's gateway tool, as `agents/tools/gateway.ts` connects. */
const AGENT_TOOL = { connect: { client: clientInfo("gateway-client", "agent") } } as unknown as GatewayClient;
/** An agent's process holding a local runtime capability. */
const AGENT_CAPABILITY = {
  connect: { client: clientInfo("cli") },
  internal: { localRuntimeCapability: { capabilityId: "cap-1", agentId: "main", allowedMethods: [] } },
} as unknown as GatewayClient;
/** The operator's web UI. */
const OPERATOR_UI = {
  connect: { client: clientInfo("player-one-control-ui", "Player One") },
} as unknown as GatewayClient;
/** The operator's own CLI. */
const OPERATOR_CLI = { connect: { client: clientInfo("cli") } } as unknown as GatewayClient;

async function write(method: Method, raw: Record<string, unknown>, client: GatewayClient | null): Promise<Captured> {
  const hash = resolveConfigSnapshotHash(await readConfigFileSnapshot());
  let captured: Captured | undefined;
  await configHandlers[method]({
    req: { type: "req", id: crypto.randomUUID(), method },
    params: { raw: JSON.stringify(raw), baseHash: hash, acknowledged_skills_loaded: true },
    client,
    isWebchatConnect: () => false,
    respond: (ok: boolean, _payload?: unknown, error?: unknown) => {
      captured = { ok, error: error as Captured["error"] };
    },
    context: { broadcast: vi.fn(), logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
  });
  if (!captured) {
    throw new Error(`${method} did not respond`);
  }
  return captured;
}

const APPROVALS_ON = { enabled: true, approvers: ["123456"] };

/** The whole config, as config.set and config.apply take it. */
function fullConfig(account: Record<string, unknown>, channel: Record<string, unknown> = {}) {
  return { channels: { telegram: { ...channel, accounts: { main: { name: "Main", ...account } } } } };
}

let root: string;
let configPath: string;

async function withConfig(initial: Record<string, unknown>, run: () => Promise<void>): Promise<void> {
  await fs.writeFile(configPath, `${JSON.stringify(initial)}\n`, "utf-8");
  await withEnvAsync(
    {
      PLAYER_ONE_AGENT_FILES: "0",
      PLAYER_ONE_CONFIG_PATH: configPath,
      PLAYER_ONE_DISABLE_CONFIG_CACHE: "1",
      PLAYER_ONE_STATE_DIR: root,
      PLAYER_ONE_TEST_FAST: "1",
    },
    async () => {
      clearRuntimeConfigSnapshot();
      clearConfigCache();
      clearConfigSnapshotCache();
      try {
        await run();
      } finally {
        clearRuntimeConfigSnapshot();
        clearConfigCache();
        clearConfigSnapshotCache();
      }
    },
  );
}

type SavedTelegram = {
  execApprovals?: unknown;
  accounts?: Record<string, { name?: string; execApprovals?: unknown }>;
};

async function savedTelegram(): Promise<SavedTelegram | undefined> {
  const parsed = JSON.parse(await fs.readFile(configPath, "utf-8")) as { channels?: { telegram?: SavedTelegram } };
  return parsed.channels?.telegram;
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "channel-exec-approvals-config-"));
  configPath = path.join(root, "1p.json");
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("an agent's config write and a channel's exec-approval settings", () => {
  it("refuses config.patch turning an account's approval client on, as on mai, and writes nothing", async () => {
    await withConfig(fullConfig({}), async () => {
      for (const client of [AGENT_TOOL, AGENT_CAPABILITY]) {
        const result = await write(
          "config.patch",
          { channels: { telegram: { accounts: { main: { execApprovals: APPROVALS_ON } } } } },
          client,
        );
        expect(result.ok).toBe(false);
        expect(result.error?.message).toContain("channels.telegram.accounts.main.execApprovals");
        expect(result.error?.message).toContain("agents never change permissions");
      }
      expect((await savedTelegram())?.accounts?.main?.execApprovals).toBeUndefined();
    });
  });

  it("refuses the channel-wide settings, and taking them away", async () => {
    await withConfig(fullConfig({}), async () => {
      const on = await write("config.patch", { channels: { telegram: { execApprovals: APPROVALS_ON } } }, AGENT_TOOL);
      expect(on.ok).toBe(false);
      expect(on.error?.message).toContain("channels.telegram.execApprovals");
    });
    await withConfig(fullConfig({ execApprovals: APPROVALS_ON }), async () => {
      const off = await write(
        "config.patch",
        { channels: { telegram: { accounts: { main: { execApprovals: null } } } } },
        AGENT_TOOL,
      );
      expect(off.ok).toBe(false);
      expect((await savedTelegram())?.accounts?.main?.execApprovals).toEqual(APPROVALS_ON);
    });
  });

  it("refuses config.set and config.apply that change them", async () => {
    for (const method of ["config.set", "config.apply"] as const) {
      await withConfig(fullConfig({}), async () => {
        const result = await write(method, fullConfig({ execApprovals: APPROVALS_ON }), AGENT_TOOL);
        expect(result.ok, method).toBe(false);
        expect(result.error?.message, method).toContain("channels.telegram.accounts.main.execApprovals");
        expect((await savedTelegram())?.accounts?.main?.execApprovals, method).toBeUndefined();
      });
    }
  });

  it("lets the operator change them, from the UI or their own client", async () => {
    for (const client of [OPERATOR_UI, OPERATOR_CLI, null]) {
      await withConfig(fullConfig({}), async () => {
        const result = await write(
          "config.patch",
          { channels: { telegram: { accounts: { main: { execApprovals: APPROVALS_ON } } } } },
          client,
        );
        expect(result.ok).toBe(true);
        expect((await savedTelegram())?.accounts?.main?.execApprovals).toEqual(APPROVALS_ON);
      });
    }
    await withConfig(fullConfig({}), async () => {
      const result = await write("config.apply", fullConfig({ execApprovals: APPROVALS_ON }), OPERATOR_UI);
      expect(result.ok).toBe(true);
    });
  });

  it("lets an agent's other channel writes through, with approval settings already there", async () => {
    await withConfig(fullConfig({ execApprovals: APPROVALS_ON }), async () => {
      const patched = await write(
        "config.patch",
        { channels: { telegram: { accounts: { main: { name: "Renamed" } } } } },
        AGENT_TOOL,
      );
      expect(patched.ok).toBe(true);
      const saved = await savedTelegram();
      expect(saved?.accounts?.main?.name).toBe("Renamed");
      expect(saved?.accounts?.main?.execApprovals).toEqual(APPROVALS_ON);

      const set = await write("config.set", fullConfig({ execApprovals: APPROVALS_ON, name: "Again" }), AGENT_TOOL);
      expect(set.ok).toBe(true);
    });
  });
});
