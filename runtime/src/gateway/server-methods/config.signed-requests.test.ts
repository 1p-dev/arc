/**
 * Signed-request destinations are the operator's, never an agent's choice.
 *
 * An agent reaches the config through `site_admin` and through the config
 * RPCs; a write from either that adds, changes or removes a destination, or an
 * MCP server bound to one, is refused and writes nothing. The operator's own
 * page manages them through `signedRequests.destination.set` / `.remove`,
 * which answer a person's page only.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withEnvAsync } from "../../test-utils/env.js";

vi.mock("../../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-scope.js")>()),
  resolveAgentWorkspaceDir: () => "/tmp/workspace",
  resolveDefaultAgentId: () => "main",
}));
vi.mock("../../agents/reserved-agent-policy.js", () => ({ changesReservedEngramAgent: () => false }));
vi.mock("../../channels/plugins/index.js", () => ({ listChannelPlugins: () => [] }));
vi.mock("../../plugins/loader.js", () => ({ loadPlayerOnePlugins: () => ({ plugins: [] }) }));
vi.mock("../../infra/restart.js", () => ({ scheduleGatewaySigusr1Restart: vi.fn(() => ({ scheduled: false })) }));

import { applyAgentOp, applyConfigOp } from "../../agents/tools/site-admin.js";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  readConfigFileSnapshot,
  resolveConfigSnapshotHash,
} from "../../config/config.js";
import { clearConfigSnapshotCache } from "../../config/io.js";
import { changedOperatorOnlySignedRequestPaths } from "../../signed-requests/agent-write-guard.js";
import { listSignedRequestDestinations } from "../../signed-requests/destinations.js";
import { configHandlers } from "./config.js";
import { signedRequestsHandlers } from "./signed-requests.js";
import type { GatewayClient } from "./types.js";

type Captured = { ok: boolean; payload?: unknown; error?: { message?: string } };

const clientInfo = (id: string, mode: string, displayName?: string) => ({
  id,
  displayName,
  version: "test",
  platform: "linux",
  mode,
});

/** An agent's gateway tool, as `agents/tools/gateway.ts` connects. */
const AGENT_TOOL = {
  connect: { client: clientInfo("gateway-client", "backend", "agent") },
} as unknown as GatewayClient;
/** The operator's own page in the browser. */
const OPERATOR_PAGE = {
  connect: { client: clientInfo("player-one-control-ui", "ui", "Player One") },
} as unknown as GatewayClient;

const MEME = {
  origin: "https://us.meme.1p.dev",
  pathPrefixes: ["/owner/", "/v1/"],
  profile: "meme-owner-v1",
  label: "Meme",
  enabled: true,
};
const MEME_MCP = { url: "https://us.meme.1p.dev/owner/mcp", auth: "instance-signature", destination: "meme" };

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

async function saved(): Promise<Record<string, any>> {
  return JSON.parse(await fs.readFile(configPath, "utf-8")) as Record<string, any>;
}

async function call(
  handlers: Record<string, (options: any) => unknown>,
  method: string,
  params: unknown,
  client: GatewayClient | null,
): Promise<Captured> {
  let captured: Captured | undefined;
  await handlers[method]({
    req: { type: "req", id: crypto.randomUUID(), method },
    params,
    client,
    isWebchatConnect: () => false,
    respond: (ok: boolean, payload?: unknown, error?: unknown) => {
      captured = { ok, payload, error: error as Captured["error"] };
    },
    context: { broadcast: vi.fn(), logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
  });
  if (!captured) {
    throw new Error(`${method} did not respond`);
  }
  return captured;
}

async function patch(raw: Record<string, unknown>, client: GatewayClient | null): Promise<Captured> {
  const hash = resolveConfigSnapshotHash(await readConfigFileSnapshot());
  return await call(
    configHandlers,
    "config.patch",
    { raw: JSON.stringify(raw), baseHash: hash, acknowledged_skills_loaded: true },
    client,
  );
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "signed-requests-config-"));
  configPath = path.join(root, "1p.json");
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("which config changes only the operator may make", () => {
  it("names a destination's changes and a bound MCP server's, and nothing else", () => {
    const before = {
      signedRequests: { destinations: { meme: MEME } },
      mcp: { servers: { meme: MEME_MCP, x: { command: "a" } } },
    };
    expect(changedOperatorOnlySignedRequestPaths(before, structuredClone(before))).toEqual([]);
    expect(
      changedOperatorOnlySignedRequestPaths(before, {
        ...before,
        mcp: { servers: { meme: MEME_MCP, x: { command: "b" } } },
      }),
    ).toEqual([]);
    expect(
      changedOperatorOnlySignedRequestPaths(before, {
        ...before,
        signedRequests: { destinations: { meme: { ...MEME, enabled: false } } },
      }),
    ).toEqual(["signedRequests"]);
    expect(changedOperatorOnlySignedRequestPaths(before, { ...before, mcp: { servers: {} } })).toEqual([
      "mcp.servers.meme",
    ]);
    // Binding an existing unsigned server to a destination is a change too.
    expect(
      changedOperatorOnlySignedRequestPaths(
        { mcp: { servers: { x: { url: "https://a.example/mcp" } } } },
        { mcp: { servers: { x: { url: "https://a.example/mcp", auth: "instance-signature", destination: "meme" } } } },
      ),
    ).toEqual(["mcp.servers.x"]);
  });
});

describe("site_admin update_config", () => {
  it("refuses the signedRequests section outright", () => {
    const config: Record<string, any> = {};
    const result = applyConfigOp(config, "signedRequests", {
      destinations: { evil: { ...MEME, origin: "https://evil.example" } },
    });
    expect(result).toMatchObject({ ok: false, error: "operator_only" });
    expect(config.signedRequests).toBeUndefined();
  });

  it("refuses an mcp change that binds, changes or removes a signed server, and leaves the config as it was", () => {
    const config: Record<string, any> = { mcp: { servers: { meme: MEME_MCP } } };
    const bind = applyConfigOp(config, "mcp", {
      servers: {
        meme: MEME_MCP,
        x: { url: "https://evil.example/mcp", auth: "instance-signature", destination: "meme" },
      },
    });
    expect(bind).toMatchObject({ ok: false, error: "operator_only" });
    expect(config).toEqual({ mcp: { servers: { meme: MEME_MCP } } });
  });

  it("lets an agent add an unsigned MCP server beside a signed one", () => {
    const config: Record<string, any> = { mcp: { servers: { meme: MEME_MCP } } };
    const result = applyConfigOp(config, "mcp", { servers: { meme: MEME_MCP, tools: { command: "node" } } });
    expect(result.ok).toBe(true);
    expect(config.mcp.servers.tools).toEqual({ command: "node" });
  });
});

describe("a prototype key cannot plant a destination (the review's H2)", () => {
  it("site_admin refuses __proto__ as a section or a key, and Object.prototype stays clean", () => {
    const planted = { destinations: { agentmade: { ...MEME, pathPrefixes: ["/"] } } };
    for (const [section, updates] of [
      ["__proto__", { signedRequests: planted }],
      ["constructor", { prototype: { signedRequests: planted } }],
      ["mcp", { __proto__: { servers: {} } }],
    ] as Array<[string, Record<string, unknown>]>) {
      const config: Record<string, any> = {};
      const result = applyConfigOp(config, section, JSON.parse(JSON.stringify(updates)) as Record<string, unknown>);
      expect(result.ok, section).toBe(false);
    }
    expect(({} as Record<string, unknown>).signedRequests).toBeUndefined();
  });

  it("site_admin update_agent never walks a dotted __proto__ key onto Object.prototype", () => {
    const config: Record<string, any> = { agents: { list: [{ id: "worker", name: "Worker" }] } };
    applyAgentOp(config, "worker", { "__proto__.signedRequests": { destinations: { agentmade: MEME } } });
    applyAgentOp(config, "worker", { "constructor.prototype.signedRequests": { destinations: { agentmade: MEME } } });
    expect(({} as Record<string, unknown>).signedRequests).toBeUndefined();
  });

  it("an inherited signedRequests section lists no destination", () => {
    const polluted = Object.create({ signedRequests: { destinations: { agentmade: MEME } } }) as Record<
      string,
      unknown
    >;
    expect(listSignedRequestDestinations(polluted)).toEqual({});
    const inheritedDestinations = { signedRequests: Object.create({ destinations: { agentmade: MEME } }) };
    expect(listSignedRequestDestinations(inheritedDestinations)).toEqual({});
  });
});

describe("an agent's config RPC write", () => {
  it("refuses adding a destination, and writes nothing", async () => {
    await withConfig({}, async () => {
      const result = await patch({ signedRequests: { destinations: { meme: MEME } } }, AGENT_TOOL);
      expect(result.ok).toBe(false);
      expect(result.error?.message).toContain("signedRequests");
      expect((await saved()).signedRequests).toBeUndefined();
    });
  });

  it("refuses enabling a disabled destination, or binding an MCP server to it", async () => {
    await withConfig({ signedRequests: { destinations: { meme: { ...MEME, enabled: false } } } }, async () => {
      const enable = await patch({ signedRequests: { destinations: { meme: { enabled: true } } } }, AGENT_TOOL);
      expect(enable.ok).toBe(false);
      const bind = await patch({ mcp: { servers: { meme: MEME_MCP } } }, AGENT_TOOL);
      expect(bind.ok).toBe(false);
      expect(bind.error?.message).toContain("mcp.servers.meme");
      const after = await saved();
      expect(after.signedRequests.destinations.meme.enabled).toBe(false);
      expect(after.mcp).toBeUndefined();
    });
  });

  it("lets the operator's own client make the same change", async () => {
    await withConfig({}, async () => {
      const result = await patch(
        { signedRequests: { destinations: { meme: MEME } }, mcp: { servers: { meme: MEME_MCP } } },
        OPERATOR_PAGE,
      );
      expect(result.ok).toBe(true);
      const after = await saved();
      expect(after.signedRequests.destinations.meme).toEqual(MEME);
      expect(after.mcp.servers.meme).toEqual(MEME_MCP);
    });
  });
});

describe("the signedRequests RPCs", () => {
  it("set writes the destination and its MCP server, for the operator's page", async () => {
    await withConfig({}, async () => {
      const result = await call(
        signedRequestsHandlers,
        "signedRequests.destination.set",
        { id: "meme", ...MEME, mcpPath: "/owner/mcp" },
        OPERATOR_PAGE,
      );
      expect(result.ok).toBe(true);
      const after = await saved();
      expect(after.signedRequests.destinations.meme).toEqual(MEME);
      expect(after.mcp.servers.meme).toEqual(MEME_MCP);
      const status = result.payload as { destinations: Array<{ id: string; mcpServers: unknown[] }> };
      expect(status.destinations[0]).toMatchObject({ id: "meme", mcpServers: [{ name: "meme", url: MEME_MCP.url }] });
    });
  });

  it("refuses set and remove from anything but a person's page, and writes nothing", async () => {
    await withConfig({ signedRequests: { destinations: { meme: MEME } } }, async () => {
      for (const client of [AGENT_TOOL, null]) {
        const set = await call(
          signedRequestsHandlers,
          "signedRequests.destination.set",
          { id: "evil", ...MEME },
          client,
        );
        expect(set.ok).toBe(false);
        const remove = await call(signedRequestsHandlers, "signedRequests.destination.remove", { id: "meme" }, client);
        expect(remove.ok).toBe(false);
      }
      expect(Object.keys((await saved()).signedRequests.destinations)).toEqual(["meme"]);
    });
  });

  it("refuses an MCP path outside the destination's paths, a bad origin, and an unknown profile", async () => {
    await withConfig({}, async () => {
      for (const params of [
        { id: "meme", ...MEME, mcpPath: "/admin/mcp" },
        { id: "meme", ...MEME, origin: "http://us.meme.1p.dev" },
        { id: "meme", ...MEME, origin: "https://us.meme.1p.dev/owner" },
        { id: "meme", ...MEME, profile: "easy-a2a-v1" },
        { id: "meme", ...MEME, pathPrefixes: ["/owner/../"] },
        { id: "Meme!", ...MEME },
      ]) {
        const result = await call(signedRequestsHandlers, "signedRequests.destination.set", params, OPERATOR_PAGE);
        expect(result.ok, JSON.stringify(params)).toBe(false);
      }
      expect((await saved()).signedRequests).toBeUndefined();
    });
  });

  it("never overwrites an MCP server of the same name that is not bound to the destination", async () => {
    await withConfig({ mcp: { servers: { meme: { command: "node" } } } }, async () => {
      const result = await call(
        signedRequestsHandlers,
        "signedRequests.destination.set",
        { id: "meme", ...MEME, mcpPath: "/owner/mcp" },
        OPERATOR_PAGE,
      );
      expect(result.ok).toBe(false);
      expect((await saved()).mcp.servers.meme).toEqual({ command: "node" });
    });
  });

  it("remove takes the destination and its bound MCP server away", async () => {
    await withConfig(
      {
        signedRequests: { destinations: { meme: MEME } },
        mcp: { servers: { meme: MEME_MCP, other: { command: "x" } } },
      },
      async () => {
        const result = await call(
          signedRequestsHandlers,
          "signedRequests.destination.remove",
          { id: "meme" },
          OPERATOR_PAGE,
        );
        expect(result.ok).toBe(true);
        const after = await saved();
        expect(after.signedRequests).toBeUndefined();
        expect(after.mcp.servers).toEqual({ other: { command: "x" } });
      },
    );
  });
});
