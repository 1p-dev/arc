import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DynamicToolDefinition } from "../agents/tools/dynamic/schema.js";
import { readDefinitionSync } from "../agents/tools/dynamic/storage.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  createDynamicToolPrivateNetworkOptInMigration,
  DYNAMIC_TOOL_PRIVATE_NETWORK_OPT_IN_ID,
} from "./2026-12-13-dynamic-tool-private-network-opt-in.js";
import { PLAYER_ONE_MIGRATIONS, preparePlayerOneMigrations, runPlayerOneMigrations } from "./index.js";

function writeTool(stateDir: string, def: DynamicToolDefinition): void {
  const dir = path.join(stateDir, "dynamic-tools", def.name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "definition.json"), JSON.stringify(def, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
}

function makeHttpTool(
  name: string,
  url: string,
  extra: Partial<DynamicToolDefinition> & { allowPrivateNetwork?: boolean } = {},
): DynamicToolDefinition {
  const { allowPrivateNetwork, ...rest } = extra;
  return {
    name,
    description: `Dynamic HTTP tool ${name} for migration test`,
    input_schema: { type: "object", properties: {} },
    impl: {
      kind: "http",
      method: "GET",
      url,
      ...(allowPrivateNetwork !== undefined ? { allowPrivateNetwork } : {}),
    },
    response: { fields: ["ok"] },
    availableToAgents: ["support"],
    createdAt: "2026-07-01T00:00:00.000Z",
    createdBy: "main",
    version: 1,
    ...rest,
  };
}

describe("2026-12-13-dynamic-tool-private-network-opt-in", () => {
  let stateDir: string;
  const savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  const silentLog = { info() {}, warn() {} };

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dyn-private-optin-mig-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  });

  afterEach(() => {
    closePlayerOneDb();
    delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for("player-one.gatewayProcessOwnership")];
    if (savedStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("is registered in PLAYER_ONE_MIGRATIONS with an async prepare hook", () => {
    const registered = PLAYER_ONE_MIGRATIONS.find((entry) => entry.id === DYNAMIC_TOOL_PRIVATE_NETWORK_OPT_IN_ID);
    expect(registered).toBeDefined();
    expect(typeof registered?.prepare).toBe("function");
  });

  it("sets allowPrivateNetwork: true on live private-host HTTP tools and leaves all others untouched", async () => {
    writeTool(stateDir, makeHttpTool("sandbox_calendar_freebusy", "http://127.0.0.1:8807/freebusy"));
    writeTool(stateDir, makeHttpTool("sandbox_lan_crm", "http://192.168.1.25:8080/api"));
    writeTool(stateDir, makeHttpTool("sandbox_local_host", "http://service.local/status"));
    writeTool(stateDir, makeHttpTool("sandbox_public_api", "https://api.example.com/v1/items"));
    writeTool(
      stateDir,
      makeHttpTool("sandbox_explicit_false", "http://127.0.0.1:9999/nope", { allowPrivateNetwork: false }),
    );
    writeTool(
      stateDir,
      makeHttpTool("sandbox_retired_local", "http://127.0.0.1:18789/old", {
        retiredAt: "2026-07-02T00:00:00.000Z",
      }),
    );
    writeTool(stateDir, {
      name: "sandbox_instance_info",
      description: "Alias tool untouched by HTTP migration",
      input_schema: { type: "object", properties: {} },
      impl: { kind: "alias", target: "instance_info" },
      response: { fields: ["version"] },
      availableToAgents: ["support"],
      createdAt: "2026-07-01T00:00:00.000Z",
      createdBy: "main",
      version: 1,
    });

    const lookup = vi.fn(async (hostname: string) => {
      if (hostname === "api.example.com") {
        return [{ address: "93.184.216.34", family: 4 }];
      }
      throw new Error(`unexpected lookup for ${hostname}`);
    });

    const mig = createDynamicToolPrivateNetworkOptInMigration({ lookup });
    const prepared = await mig.prepare?.({ log: silentLog });
    const ctx = { db: {} as never, log: silentLog, prepared };

    // Only the non-literal public candidate needed DNS lookup.
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith("api.example.com", { all: true });

    expect(mig.verify(ctx)).toBe(false);

    mig.run(ctx);
    expect(mig.verify(ctx)).toBe(true);

    // Live private/local HTTP tools received allowPrivateNetwork: true
    for (const name of ["sandbox_calendar_freebusy", "sandbox_lan_crm", "sandbox_local_host"]) {
      const def = readDefinitionSync(name);
      expect(def?.impl.kind === "http" && def.impl.allowPrivateNetwork).toBe(true);
    }
    // Public HTTP tool stays strict (no allowPrivateNetwork added)
    const pub = readDefinitionSync("sandbox_public_api");
    expect(pub?.impl.kind === "http" && pub.impl.allowPrivateNetwork).toBeUndefined();
    // Explicit opt-out is preserved
    const explicitFalse = readDefinitionSync("sandbox_explicit_false");
    expect(explicitFalse?.impl.kind === "http" && explicitFalse.impl.allowPrivateNetwork).toBe(false);
    // Retired private tool stays untouched
    const retired = readDefinitionSync("sandbox_retired_local");
    expect(retired?.impl.kind === "http" && retired.impl.allowPrivateNetwork).toBeUndefined();

    // Idempotent: a second run changes nothing
    const beforeSecondRun = fs.readFileSync(
      path.join(stateDir, "dynamic-tools", "sandbox_calendar_freebusy", "definition.json"),
      "utf8",
    );
    mig.run(ctx);
    expect(mig.verify(ctx)).toBe(true);
    expect(
      fs.readFileSync(path.join(stateDir, "dynamic-tools", "sandbox_calendar_freebusy", "definition.json"), "utf8"),
    ).toBe(beforeSecondRun);
  });

  it("opts in DNS names resolving to private or CGNAT addresses, leaves public and failed lookups alone", async () => {
    claimGatewayProcessOwnership();
    writeTool(stateDir, makeHttpTool("sandbox_dns_private", "https://internal.corp.example/api"));
    writeTool(stateDir, makeHttpTool("sandbox_dns_tailnet", "https://box.tailnet.ts.net:8443/status"));
    writeTool(stateDir, makeHttpTool("sandbox_dns_mixed", "https://dual.corp.example/health"));
    writeTool(stateDir, makeHttpTool("sandbox_dns_public", "https://public.example.com/v1"));
    writeTool(stateDir, makeHttpTool("sandbox_dns_failed", "https://offline.internal.example/v1"));

    const lookup = vi.fn(async (hostname: string) => {
      switch (hostname) {
        case "internal.corp.example":
          return [{ address: "10.0.0.42", family: 4 }];
        case "box.tailnet.ts.net":
          return [{ address: "100.64.0.5", family: 4 }];
        case "dual.corp.example":
          return [
            { address: "93.184.216.34", family: 4 },
            { address: "192.168.10.5", family: 4 },
          ];
        case "public.example.com":
          return [{ address: "93.184.216.34", family: 4 }];
        case "offline.internal.example": {
          const err = new Error("getaddrinfo ENOTFOUND offline.internal.example") as NodeJS.ErrnoException;
          err.code = "ENOTFOUND";
          throw err;
        }
        default:
          throw new Error(`unexpected lookup for ${hostname}`);
      }
    });

    const mig = createDynamicToolPrivateNetworkOptInMigration({ lookup });
    const prepared = await preparePlayerOneMigrations({ migrations: [mig], log: silentLog });
    const summary = runPlayerOneMigrations({ migrations: [mig], log: silentLog, prepared });

    expect(summary.results).toMatchObject([
      { id: DYNAMIC_TOOL_PRIVATE_NETWORK_OPT_IN_ID, outcome: "ran", verified: true },
    ]);

    for (const name of ["sandbox_dns_private", "sandbox_dns_tailnet", "sandbox_dns_mixed"]) {
      const def = readDefinitionSync(name);
      expect(def?.impl.kind === "http" && def.impl.allowPrivateNetwork, name).toBe(true);
    }

    const pub = readDefinitionSync("sandbox_dns_public");
    expect(pub?.impl.kind === "http" && pub.impl.allowPrivateNetwork).toBeUndefined();

    const failed = readDefinitionSync("sandbox_dns_failed");
    expect(failed?.impl.kind === "http" && failed.impl.allowPrivateNetwork).toBeUndefined();
  });

  it("verifies cleanly on an empty install without rewriting anything or doing DNS lookups", async () => {
    const lookup = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);
    const mig = createDynamicToolPrivateNetworkOptInMigration({ lookup });
    const prepared = await mig.prepare?.({ log: silentLog });
    expect(lookup).not.toHaveBeenCalled();
    expect(mig.verify({ db: {} as never, log: silentLog, prepared })).toBe(true);
  });

  it("runs cleanly through preparePlayerOneMigrations + runPlayerOneMigrations and records its marker once", async () => {
    claimGatewayProcessOwnership();
    writeTool(stateDir, makeHttpTool("sandbox_calendar_freebusy", "http://127.0.0.1:8807/freebusy"));
    const lookup = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);
    const mig = createDynamicToolPrivateNetworkOptInMigration({ lookup });

    const firstPrepared = await preparePlayerOneMigrations({ migrations: [mig], log: silentLog });
    const first = runPlayerOneMigrations({
      migrations: [mig],
      log: silentLog,
      prepared: firstPrepared,
    });
    expect(first.results).toMatchObject([
      { id: DYNAMIC_TOOL_PRIVATE_NETWORK_OPT_IN_ID, outcome: "ran", verified: true },
    ]);

    const secondPrepared = await preparePlayerOneMigrations({ migrations: [mig], log: silentLog });
    expect(secondPrepared.has(DYNAMIC_TOOL_PRIVATE_NETWORK_OPT_IN_ID)).toBe(false);
    const second = runPlayerOneMigrations({
      migrations: [mig],
      log: silentLog,
      prepared: secondPrepared,
    });
    expect(second.results).toMatchObject([{ id: DYNAMIC_TOOL_PRIVATE_NETWORK_OPT_IN_ID, outcome: "already-marked" }]);
  });

  it("defers without writing when run without prepare", () => {
    claimGatewayProcessOwnership();
    writeTool(stateDir, makeHttpTool("sandbox_calendar_freebusy", "http://127.0.0.1:8807/freebusy"));
    const mig = createDynamicToolPrivateNetworkOptInMigration();
    const summary = runPlayerOneMigrations({ migrations: [mig], log: silentLog });
    expect(summary.results).toMatchObject([{ id: DYNAMIC_TOOL_PRIVATE_NETWORK_OPT_IN_ID, outcome: "failed" }]);
    const def = readDefinitionSync("sandbox_calendar_freebusy");
    expect(def?.impl.kind === "http" && def.impl.allowPrivateNetwork).toBeUndefined();
  });
});
