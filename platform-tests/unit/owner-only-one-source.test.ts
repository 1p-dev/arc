import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  OWNER_ONLY_TOOL_NAME_FALLBACKS,
  isOwnerOnlyToolName,
  teachOwnerOnlyToolName,
} from "player-one/plugin-sdk/tool-policy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { __clearAllowlistCache } from "../../runtime/src/agents/tools/policy/allowlist.js";
import { classifyNotFound, classifyNotFoundFromAllowlist } from "../../runtime/src/agents/tools/policy/not-found.js";
import { createToolsLoadTool } from "../../runtime/src/agents/tools/policy/tools-load.js";
import { getTool, recordPluginTool } from "../../runtime/src/agents/tools/registry/catalog.js";

/**
 * Chunk 07 stage two: "is this NAME owner-only" has ONE source,
 * `runtime/src/agents/tools/policy/owner-only.ts` (a static seed plus every
 * name a tool declares with `ownerOnly: true`, learned at the boot probe and
 * at dispatch). This replaces chunk 05's three-sites measurement
 * (owner-only-three-sites.test.ts): the catalogue no longer carries a flag,
 * and the four consumers (tools_load, dispatch, the not-found classifier, the
 * alias-target check) read the one set.
 *
 * The ruled change (coordinator, 2026-08-29): an owner-only NAME is
 * classified `owner_only` whether or not the catalogue lists it, so
 * `whatsapp_login` no longer comes back `unknown`.
 */

// The runtime's own declarations (player-one-tools.owner-authorization.test.ts
// pins the constructors) plus the WhatsApp extension's login tool, and the
// operator's own team message display (`team_chat_display`, declared
// owner-only at construction and on every agent, sandboxed ones included).
const SEED = [
  "whatsapp_login",
  "cron",
  "gateway",
  "nodes",
  "connections",
  "channel_pairing",
  "channel_inbound",
  "webhook",
  "team_chat_display",
  "memory_accounts",
  "harness_pools",
  "harness_computer_consent",
  "harness_setup",
  "trash",
  "sessions_delete",
  "sessions_restore_from_trash",
  "sessions_batch",
  "sessions_recover_all",
  "sessions_repoint",
  "sessions_adopt",
];

// Two managed agents with no policy (a null allowlist), so the owner-only
// answer is the only gate the classifier and the loader consult.
const UNMANAGED = "zz-one-source-unmanaged";
const WORKER = "zz-one-source-worker";
let directory = "";
const previous: Record<string, string | undefined> = {};

beforeAll(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "owner-only-one-source-"));
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"]) previous[key] = process.env[key];
  process.env.PLAYER_ONE_STATE_DIR = directory;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(directory, "1p.json");
  fs.writeFileSync(
    process.env.PLAYER_ONE_CONFIG_PATH,
    JSON.stringify({ agents: { list: [{ id: UNMANAGED }, { id: WORKER }] } }),
  );
  __clearAllowlistCache();
});

afterAll(() => {
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"]) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
  fs.rmSync(directory, { recursive: true, force: true });
  __clearAllowlistCache();
});

const NAMES = [
  "oc_cron",
  "cron",
  "gateway",
  "oc_nodes",
  "nodes",
  "connections",
  "channel_pairing",
  "channel_inbound",
  "webhook",
  "whatsapp_login",
  "oc_browser",
  "teammate",
  "tools_load",
  "timer",
  "oc_sessions_delete",
  "oc_sessions_repoint",
  "oc_sessions_reload",
] as const;

describe("owner-only: one source", () => {
  it("seeds exactly the names the gateway declares", () => {
    expect([...OWNER_ONLY_TOOL_NAME_FALLBACKS].sort()).toEqual([...SEED].sort());
  });

  it("answers the same for every name the three old sites disagreed on", () => {
    expect(NAMES.map((name) => [name, isOwnerOnlyToolName(name)])).toEqual([
      ["oc_cron", true],
      ["cron", true],
      ["gateway", true],
      ["oc_nodes", true],
      ["nodes", true],
      // The three the old runtime name set lacked and the catalogue flagged:
      // seeded, so no catalogue is needed to answer.
      ["connections", true],
      ["channel_pairing", true],
      ["channel_inbound", true],
      ["webhook", true],
      // The former divergence: owner-only everywhere now.
      ["whatsapp_login", true],
      ["oc_browser", false],
      ["teammate", false],
      ["tools_load", false],
      ["timer", false],
      // The recovery tools that trash, delete or rewire chats, by their registered spelling; the read-only ones stay open.
      ["oc_sessions_delete", true],
      ["oc_sessions_repoint", true],
      ["oc_sessions_reload", false],
    ]);
  });

  it("learns a name a plugin tool declares at registration, and stores no flag in the catalogue", () => {
    expect(isOwnerOnlyToolName("zz_one_source_plugin")).toBe(false);
    recordPluginTool({ name: "zz_one_source_plugin", description: "declares itself owner-only", ownerOnly: true });
    expect(isOwnerOnlyToolName("zz_one_source_plugin")).toBe(true);
    expect(getTool("zz_one_source_plugin")).toEqual({
      name: "zz_one_source_plugin",
      label: undefined,
      description: "declares itself owner-only",
      parameters: undefined,
      source: "plugin",
    });
    // A later registration without the flag does not un-teach it: the
    // declaration was made in this process and dispatch would still strip it.
    recordPluginTool({ name: "zz_one_source_plugin", description: "re-registered" });
    expect(isOwnerOnlyToolName("zz_one_source_plugin")).toBe(true);
  });

  it("matches the registered and the canonical name of a learned tool", () => {
    teachOwnerOnlyToolName("oc_zz_one_source_taught");
    expect(isOwnerOnlyToolName("zz_one_source_taught")).toBe(true);
    expect(isOwnerOnlyToolName("OC_ZZ_ONE_SOURCE_TAUGHT")).toBe(true);
    expect(isOwnerOnlyToolName("")).toBe(false);
  });
});

describe("owner-only: the classifier reads the one source, decisively", () => {
  it("classifies an owner-only name the catalogue does not list as owner_only, not unknown", () => {
    expect(getTool("whatsapp_login")).toBeUndefined();
    expect(classifyNotFound({ agentId: UNMANAGED, toolName: "whatsapp_login" })).toEqual({
      notFoundCase: "owner_only",
    });
    expect(
      classifyNotFoundFromAllowlist({
        allowlist: null,
        toolName: "whatsapp_login",
        registryHasTool: false,
        ownerOnly: isOwnerOnlyToolName("whatsapp_login"),
      }),
    ).toEqual({ notFoundCase: "owner_only" });
  });

  it("keeps policy_denied above owner_only, and unknown for a name that is neither", () => {
    expect(
      classifyNotFoundFromAllowlist({
        allowlist: new Set(["read"]),
        toolName: "oc_cron",
        registryHasTool: true,
        ownerOnly: isOwnerOnlyToolName("oc_cron"),
      }),
    ).toEqual({ notFoundCase: "policy_denied" });
    expect(
      classifyNotFoundFromAllowlist({
        allowlist: null,
        toolName: "zz_one_source_nowhere",
        registryHasTool: false,
        ownerOnly: isOwnerOnlyToolName("zz_one_source_nowhere"),
      }),
    ).toEqual({ notFoundCase: "unknown" });
  });
});

describe("owner-only: tools_load reads the one source", () => {
  it("refuses a seeded name the catalogue never carried a flag for, and a learned plugin name, for a non-owner", async () => {
    recordPluginTool({ name: "connections", description: "connections (fixture)" });
    recordPluginTool({ name: "zz_one_source_loadable", description: "flagged at registration", ownerOnly: true });
    const tool = createToolsLoadTool(`agent:${WORKER}:one-source`, WORKER, false);
    for (const name of ["connections", "zz_one_source_loadable"]) {
      const result: Record<string, any> = await tool.execute("c", { tools: [name] }, {});
      expect(result).toMatchObject({ status: "error", error: "owner_only" });
      expect(result.message).toContain(`Owner-only, cannot load in this session: ${name}.`);
    }
  });
});
