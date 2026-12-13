/**
 * Regression tests for T-1213: queries containing Object.prototype property
 * names (notably `constructor` / `constructors`, observed live on mai) must
 * never fail the `tools`, `forge_templates`, or `agents` context_search
 * providers with `t.some is not a function` or `is not iterable`.
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearAgentProfileCache } from "../agents/agent-registry.js";
import { clearRegistrationConfigCache } from "../agents/registry/profiles.js";
import { recordPluginTool } from "../agents/tools/registry/catalog.js";
import {
  searchAgentsProvider,
  searchForgeTemplatesProvider,
  searchToolsProvider,
} from "./context-search-providers.js";

const PROTOTYPE_QUERIES = [
  "constructor",
  "constructors",
  "toString",
  "__proto__",
  "hasOwnProperty",
  // Exact failing shapes from mai transcripts (20dd9aff, 6886ea12, 94e5be53)
  "Permission class constructor ToLowerInvariant PaymentGatewayPermissions",
  "NetworkCertificateProvider class definition constructors GetCertificateAsync",
  "MoneyValue round decimal precision negative value constructor",
];

describe("context_search providers handle Object.prototype terms (T-1213)", () => {
  let tmpDir: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "cs-proto-terms-"));
    for (const key of [
      "AGENCY_BUNDLED_TEMPLATES_DIR",
      "PLAYER_ONE_CONFIG_PATH",
      "PLAYER_ONE_HOME",
      "PLAYER_ONE_STATE_DIR",
    ]) {
      savedEnv[key] = process.env[key];
    }

    const stateDir = join(tmpDir, "state");
    mkdirSync(stateDir, { recursive: true });
    process.env.PLAYER_ONE_HOME = tmpDir;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    process.env.PLAYER_ONE_CONFIG_PATH = join(stateDir, "1p.json");

    // Real local worker agent in 1p.json so searchAgentsProvider scores a profile.
    writeFileSync(
      process.env.PLAYER_ONE_CONFIG_PATH,
      JSON.stringify({
        agents: {
          list: [
            {
              id: "zz-proto-agent",
              name: "ZZ Proto Worker",
              role: "worker",
              domain: "zzproto",
              strengths: "Handles zzproto contract review.",
            },
          ],
        },
      }),
      "utf8",
    );
    clearRegistrationConfigCache();
    clearAgentProfileCache();

    // Real gallery index in temp dir so searchForgeTemplatesProvider scores a template.
    const packsDir = join(tmpDir, "packs");
    mkdirSync(packsDir, { recursive: true });
    const indexPath = join(packsDir, "_gallery-index.json");
    writeFileSync(
      indexPath,
      JSON.stringify([
        {
          id: "zz-proto-template",
          name: "ZZ Proto Template",
          title: "ZZ Proto Specialist",
          domain: "zzproto",
          description: "Handles zzproto template queries.",
          category: "Testing",
          source: "bundled",
          format: "pack",
          sandbox: false,
        },
      ]),
      "utf8",
    );
    const bumped = new Date(Date.now() + 2000);
    utimesSync(indexPath, bumped, bumped);
    process.env.AGENCY_BUNDLED_TEMPLATES_DIR = tmpDir;

    recordPluginTool({
      name: "zz_proto_tool",
      label: "ZZ Proto Tool",
      description: "Handles zzproto tool queries.",
    });
  });

  afterEach(() => {
    clearRegistrationConfigCache();
    clearAgentProfileCache();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("searchToolsProvider does not throw on prototype property words", async () => {
    for (const q of PROTOTYPE_QUERIES) {
      await expect(searchToolsProvider(q, 5)).resolves.toBeInstanceOf(Array);
    }
    const rows = await searchToolsProvider("zzproto constructor constructors", 5);
    expect(rows.some((row) => row.path === "zz_proto_tool")).toBe(true);
  });

  it("searchForgeTemplatesProvider does not throw on prototype property words", async () => {
    for (const q of PROTOTYPE_QUERIES) {
      await expect(searchForgeTemplatesProvider(q, 5)).resolves.toBeInstanceOf(Array);
    }
    const rows = await searchForgeTemplatesProvider("zzproto constructor", 5);
    expect(rows.some((row) => row.rank?.name === "zz-proto-template")).toBe(true);
  });

  it("searchAgentsProvider does not throw on prototype property words", async () => {
    for (const q of PROTOTYPE_QUERIES) {
      await expect(searchAgentsProvider(q, 5)).resolves.toBeInstanceOf(Array);
    }
    const rows = await searchAgentsProvider("zzproto constructor", 5);
    expect(rows.some((row) => row.rank?.name === "zz-proto-agent")).toBe(true);
  });
});
