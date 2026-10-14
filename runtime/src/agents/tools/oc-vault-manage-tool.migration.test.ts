import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import {
  clearVaultMigrationEntryPointsForTests,
  registerVaultMigrationEntryPoints,
} from "../../vault/migration/registry.js";
import { closeVaultRuntimeForTests, setVaultRuntimeOptionsForTests } from "../../vault/runtime.js";
import { invalidateSandboxCache } from "../sandbox/sandboxed-agents.js";
import { createOcVaultManageTool } from "./oc-vault-manage-tool.js";

/**
 * The route this tool takes to the migrations after chunk 18 inverted it: by
 * NAME through `vault/migration/registry.ts`, never by import. These cases pin
 * the route itself, because the import-graph guard can only see that the edge
 * is gone -- it cannot see that the tool still works.
 */

let root: string;
let previousConfigPath: string | undefined;
let previousStateDir: string | undefined;
let previousHome: string | undefined;

const config = { agents: { list: [{ id: "main", default: true }] } };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-vault-manage-migration-"));
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  previousHome = process.env.PLAYER_ONE_HOME;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(root, "1p.json");
  process.env.PLAYER_ONE_STATE_DIR = root;
  process.env.PLAYER_ONE_HOME = root;
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, JSON.stringify(config));
  invalidateSandboxCache();
  setVaultRuntimeOptionsForTests({
    dbPath: path.join(root, "vault.db"),
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "test-key",
      keys: { "test-key": Buffer.alloc(32, 23) },
      protection: "memory",
    }),
  });
});

afterEach(() => {
  closeVaultRuntimeForTests();
  clearVaultMigrationEntryPointsForTests();
  invalidateSandboxCache();
  for (const [key, value] of [
    ["PLAYER_ONE_CONFIG_PATH", previousConfigPath],
    ["PLAYER_ONE_STATE_DIR", previousStateDir],
    ["PLAYER_ONE_HOME", previousHome],
  ] as const) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
});

function operatorTool() {
  const tool = createOcVaultManageTool({
    agentId: "main",
    sessionKey: "operator-ui:vault",
    senderIsOwner: true,
    operatorUi: true,
    config: config as never,
  });
  if (!tool) {
    throw new Error("expected the operator surface to be available");
  }
  return tool;
}

const EMPTY_SCAN = { candidates: [], summary: {} } as never;

/** The tool's execute returns a union; this is the shape both halves share. */
type ToolResult = {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
};

async function run(action: string): Promise<ToolResult> {
  return (await operatorTool().execute("operator-ui", { action })) as ToolResult;
}

describe("oc_vault_manage reaches the migrations through the registry", () => {
  it("delegates migration_status to the registered entry points", async () => {
    const scanProviderEnvironment = vi.fn(async (_runtime: unknown) => EMPTY_SCAN);
    const scanPlayerOneConfig = vi.fn(async (_runtime: unknown) => EMPTY_SCAN);
    registerVaultMigrationEntryPoints({
      scanProviderEnvironment,
      scanPlayerOneConfig,
      importProviderEnvironment: vi.fn() as never,
      importPlayerOneConfig: vi.fn() as never,
    });

    const result = await run("migration_status");

    expect(result.isError).not.toBe(true);
    expect(scanProviderEnvironment).toHaveBeenCalledTimes(1);
    expect(scanPlayerOneConfig).toHaveBeenCalledTimes(1);
    // The runtime it hands over is the live vault service and the operator's own
    // authorization, not a fabricated one.
    const handedOver = scanProviderEnvironment.mock.calls[0]?.[0] as {
      service?: unknown;
      context?: { principalType?: string; operator?: boolean };
    };
    expect(handedOver.service).toBeTruthy();
    expect(handedOver.context?.principalType).toBe("operator");
    expect(handedOver.context?.operator).toBe(true);
  });

  it("refuses loudly when boot never registered, instead of reporting nothing to migrate", async () => {
    clearVaultMigrationEntryPointsForTests();

    const result = await run("migration_status");

    // The dangerous outcome is a clean status saying there is nothing to
    // migrate. It must be an error the operator can act on.
    expect(result.isError).toBe(true);
    const text = result.content.find((entry) => entry.type === "text")?.text ?? "";
    expect(text).not.toMatch(/"ok"\s*:\s*true/);
  });
});
