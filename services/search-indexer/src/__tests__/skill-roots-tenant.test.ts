import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, resolveEasyConfigHomeForIndexer } from "../config.js";
import { readEasySkillDocuments } from "../sources/easy.js";

/**
 * The indexer on a container tenant (#751).
 *
 * The runtime half of this defect was that three readers derived the managed
 * skills root from the STATE dir while skills-sync writes it under the CONFIG
 * HOME. This service held the same defect, on its own: it joined `"skills"`
 * onto the state dir, so on every container tenant it indexed none of the
 * shipped skills and the platform's search could not find one. Custom skills
 * survived only because they arrive through the `extraDirs` branch.
 *
 * The fixture builds the split the way a tenant has it: a state dir that
 * EXISTS and holds no `skills/`, beside a config home that holds the tree.
 */

const tempRoots: string[] = [];

function makeTempRoot(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function writeSkill(root: string, name: string): void {
  fs.mkdirSync(path.join(root, name), { recursive: true });
  fs.writeFileSync(
    path.join(root, name, "SKILL.md"),
    ["---", `name: ${name}`, `description: ${name} fixture.`, "---", "", `Body of ${name}.`, ""].join("\n"),
    "utf-8",
  );
}

function makeTenant(): { configPath: string; stateDir: string; configHome: string } {
  const root = makeTempRoot("indexer-tenant-");
  const stateDir = path.join(root, "data", "state");
  const configHome = path.join(root, "home", ".openclaw");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(path.join(configHome, "skills"), { recursive: true });
  const configPath = path.join(stateDir, "openclaw.json");
  fs.writeFileSync(configPath, "{}", "utf-8");
  return { configPath, stateDir, configHome };
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("skill roots on a container tenant", () => {
  it("indexes the shipped skills from the config home", () => {
    const tenant = makeTenant();
    writeSkill(path.join(tenant.configHome, "skills"), "tenant-managed");

    const docs = readEasySkillDocuments({
      configPath: tenant.configPath,
      stateDir: tenant.stateDir,
      configHome: tenant.configHome,
    });

    expect(docs.map((doc) => doc.source_id)).toContain("tenant-managed");
  });

  it("finds nothing when only the state dir carries a skills tree", () => {
    // The inversion. Without it the case above passes just as happily against
    // a build that reads BOTH roots, which is not the fix and would index a
    // tenant's tree twice on bare metal where the two coincide.
    const tenant = makeTenant();
    writeSkill(path.join(tenant.stateDir, "skills"), "state-dir-only");

    const docs = readEasySkillDocuments({
      configPath: tenant.configPath,
      stateDir: tenant.stateDir,
      configHome: tenant.configHome,
    });

    expect(docs.map((doc) => doc.source_id)).not.toContain("state-dir-only");
  });

  it("indexes a skill once when the two roots are the same directory, as on bare metal", () => {
    const tenant = makeTenant();
    writeSkill(path.join(tenant.configHome, "skills"), "shared-root");

    const docs = readEasySkillDocuments({
      configPath: tenant.configPath,
      stateDir: tenant.configHome,
      configHome: tenant.configHome,
    });

    expect(docs.filter((doc) => doc.source_id === "shared-root")).toHaveLength(1);
  });
});

describe("the config home this service resolves", () => {
  it("takes the deploy's answer whenever it is given one", () => {
    const root = makeTempRoot("indexer-confighome-");
    expect(resolveEasyConfigHomeForIndexer({ SEARCH_INDEXER_OPENCLAW_CONFIG_HOME: ` ${root} ` })).toBe(root);
  });

  it("prefers an existing ~/.easy, then an existing ~/.openclaw, then ~/.easy", () => {
    // The canon's rule, mirrored because this service cannot import it.
    // `runtime/src/canon/managed-skills-dir.one-owner.test.ts` pins that this
    // function keeps mirroring it.
    const bare = makeTempRoot("indexer-home-bare-");
    expect(resolveEasyConfigHomeForIndexer({}, bare)).toBe(path.join(bare, ".easy"));

    const legacy = makeTempRoot("indexer-home-legacy-");
    fs.mkdirSync(path.join(legacy, ".openclaw"), { recursive: true });
    expect(resolveEasyConfigHomeForIndexer({}, legacy)).toBe(path.join(legacy, ".openclaw"));

    const both = makeTempRoot("indexer-home-both-");
    fs.mkdirSync(path.join(both, ".openclaw"), { recursive: true });
    fs.mkdirSync(path.join(both, ".easy"), { recursive: true });
    expect(resolveEasyConfigHomeForIndexer({}, both)).toBe(path.join(both, ".easy"));
  });

  it("is carried on the loaded config, so the skills reader is never handed the state dir", () => {
    const tenant = makeTenant();
    const config = loadConfig({
      SEARCH_INDEXER_DB_PATH: path.join(tenant.stateDir, "search-indexer.db"),
      SEARCH_INDEXER_OPENCLAW_CONFIG_PATH: tenant.configPath,
      SEARCH_INDEXER_OPENCLAW_STATE_DIR: tenant.stateDir,
      SEARCH_INDEXER_OPENCLAW_CONFIG_HOME: tenant.configHome,
      SEARCH_INDEXER_PLUGIN_DB_PATH: path.join(tenant.stateDir, "orchestration.db"),
      SEARCH_INDEXER_WORKSPACE_BASE_PATH: path.join(tenant.configHome, "workspaces"),
    });

    expect(config.easyConfigHome).toBe(tenant.configHome);
    expect(config.easyConfigHome).not.toBe(config.easyStateDir);
  });
});
