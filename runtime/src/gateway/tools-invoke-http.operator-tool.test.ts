import * as fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The operator-tool grant on POST /tools/invoke. The route builds its own tool
 * list and runs the profile step itself, so the grant joins that step here as
 * it does in a run (agents/pi-tools.ts): a coordinator or worker reaches a
 * claimed operator tool only through it. A role the package's `toolRoles`
 * leaves out, a jailed caller and a tenant plugin's tool are refused.
 */

const TEST_GATEWAY_TOKEN = "test-gateway-token-1234567890"; // secret-scan-ok: fake test token

const state = vi.hoisted(() => ({
  cfg: {} as Record<string, unknown>,
  /** What createPlayerOneTools returns for the next request. */
  tools: [] as unknown[],
}));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: () => state.cfg,
}));

vi.mock("./auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth.js")>()),
  authorizeHttpGatewayConnect: async () => ({ ok: true as const, method: "token" as const }),
}));

vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logWarn: () => {},
}));

vi.mock("../agents/player-one-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/player-one-tools.js")>()),
  createPlayerOneTools: () => state.tools,
}));

const { handleToolsInvokeHttpRequest } = await import("./tools-invoke-http.js");
const { setPluginToolMeta } = await import("../plugins/tool-provenance.js");
const { claimOperatorTool, clearOperatorToolClaimsForTest } =
  await import("../agents/tools/policy/operator-tool-claims.js");
const { resolveTools } = await import("../agents/tools/policy/agent-groups.js");
const { invalidateAgentLocalResourcePrincipalCache } = await import("../agents/policy/local-resource-principal.js");

const PACKAGE = "acme-cloud";
const TOOL = "acme_admin_status";
const TENANT_TOOL = "tenant_admin_status";

function builtTool(name: string, by: { pluginId: string; operatorExtension?: true }) {
  const tool = {
    name,
    parameters: { type: "object", properties: {} },
    execute: async () => ({ ok: true, builtBy: by.pluginId }),
  };
  setPluginToolMeta(tool as never, { ...by, optional: false });
  return tool;
}

const operatorTool = () => builtTool(TOOL, { pluginId: PACKAGE, operatorExtension: true });
const tenantTool = (name: string) => builtTool(name, { pluginId: "tenant-tools" });

let directory = "";
const previous: Record<string, string | undefined> = {};
let port = 0;
let server: ReturnType<typeof createServer> | undefined;

/** The agents, in config and on disk, where the jail and principal readers look. */
function writeAgents(): void {
  state.cfg = {
    agents: {
      list: [
        { id: "main", default: true, tools: resolveTools("main") },
        { id: "coordinator", tools: resolveTools("coordinator") },
        { id: "worker", tools: resolveTools("worker") },
        // A hand-edited jailed policy that names the tool.
        { id: "jailed", sandbox: { mode: "all" }, tools: { allow: [TOOL] } },
      ],
    },
  };
  fs.writeFileSync(path.join(directory, "1p.json"), JSON.stringify(state.cfg));
  invalidateAgentLocalResourcePrincipalCache();
}

async function invoke(agentId: string, tool: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${port}/tools/invoke`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TEST_GATEWAY_TOKEN}` },
    body: JSON.stringify({ tool, args: {}, sessionKey: `agent:${agentId}:main` }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "invoke-operator-tool-"));
  for (const key of ["PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_AGENT_FILES"]) {
    previous[key] = process.env[key];
  }
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(directory, "1p.json");
  process.env.PLAYER_ONE_STATE_DIR = path.join(directory, "state");
  process.env.PLAYER_ONE_AGENT_FILES = "off";
  server = createServer((req, res) => {
    void handleToolsInvokeHttpRequest(req, res, {
      auth: { mode: "token", token: TEST_GATEWAY_TOKEN, allowTailscale: false }, // secret-scan-ok: fake test token
    }).then((handled) => {
      if (!handled) {
        res.statusCode = 404;
        res.end("not found");
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server?.once("error", reject);
    server?.listen(0, "127.0.0.1", () => {
      port = (server?.address() as AddressInfo | null)?.port ?? 0;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  invalidateAgentLocalResourcePrincipalCache();
  fs.rmSync(directory, { recursive: true, force: true });
});

beforeEach(() => {
  clearOperatorToolClaimsForTest();
  writeAgents();
});

afterEach(() => {
  clearOperatorToolClaimsForTest();
});

describe("POST /tools/invoke with an operator package's tool", () => {
  it("a coordinator and a worker invoke it through the grant; a tenant tool of the same shape is not found", async () => {
    claimOperatorTool(TOOL, { packageId: PACKAGE, roles: null });
    state.tools = [operatorTool(), tenantTool(TENANT_TOOL)];

    for (const agentId of ["coordinator", "worker"]) {
      const granted = await invoke(agentId, TOOL);
      expect(granted.status, agentId).toBe(200);
      expect(granted.body).toMatchObject({ ok: true, result: { builtBy: PACKAGE } });
      const tenant = await invoke(agentId, TENANT_TOOL);
      expect(tenant.status, agentId).toBe(404);
    }
  });

  it("without a claim the same build is an ordinary plugin tool, and the profile step strips it", async () => {
    state.tools = [operatorTool()];

    expect((await invoke("coordinator", TOOL)).status).toBe(404);
  });

  it("a worker the manifest's toolRoles leaves out is refused", async () => {
    claimOperatorTool(TOOL, { packageId: PACKAGE, roles: ["coordinator"] });
    state.tools = [operatorTool()];

    expect((await invoke("coordinator", TOOL)).status).toBe(200);
    expect((await invoke("worker", TOOL)).status).toBe(404);
  });

  it("a jailed caller is refused, even with its policy naming the tool", async () => {
    claimOperatorTool(TOOL, { packageId: PACKAGE, roles: null });
    state.tools = [operatorTool()];

    const jailed = await invoke("jailed", TOOL);
    expect(jailed.status).toBe(403);
    expect(jailed.body).toMatchObject({ ok: false, error: { type: "sandbox_boundary" } });
  });

  it("a tenant tool under the claimed name is never invoked, by main included, when the operator built none", async () => {
    claimOperatorTool(TOOL, { packageId: PACKAGE, roles: null });
    state.tools = [tenantTool(TOOL)];

    for (const agentId of ["main", "coordinator", "worker"]) {
      expect((await invoke(agentId, TOOL)).status, agentId).toBe(404);
    }
  });
});
