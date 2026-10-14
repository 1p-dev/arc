import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../config.js";
import { readPlayerOneSkillDocuments } from "../sources/player-one.js";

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

type Tenant = { configPath: string; stateDir: string; configHome: string; homeDir: string };

function makeTenant(): Tenant {
  const root = makeTempRoot("indexer-tenant-");
  const stateDir = path.join(root, "data", "state");
  const homeDir = path.join(root, "home");
  const configHome = path.join(homeDir, ".1p");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(path.join(configHome, "skills"), { recursive: true });
  const configPath = path.join(stateDir, "1p.json");
  fs.writeFileSync(configPath, "{}", "utf-8");
  return { configPath, stateDir, configHome, homeDir };
}

/** The whole env a launcher owes this service, for one tenant fixture. */
function tenantEnvironment(tenant: Tenant): NodeJS.ProcessEnv {
  return {
    SEARCH_INDEXER_DB_PATH: path.join(tenant.stateDir, "search-indexer.db"),
    SEARCH_INDEXER_PLAYER_ONE_CONFIG_PATH: tenant.configPath,
    SEARCH_INDEXER_PLAYER_ONE_STATE_DIR: tenant.stateDir,
    SEARCH_INDEXER_PLAYER_ONE_CONFIG_HOME: tenant.configHome,
    SEARCH_INDEXER_PLUGIN_DB_PATH: path.join(tenant.stateDir, "orchestration.db"),
    SEARCH_INDEXER_WORKSPACE_BASE_PATH: path.join(tenant.configHome, "workspaces"),
    SEARCH_INDEXER_HOME_DIR: tenant.homeDir,
  };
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

    const docs = readPlayerOneSkillDocuments({
      configPath: tenant.configPath,
      stateDir: tenant.stateDir,
      configHome: tenant.configHome,
      homeDir: tenant.homeDir,
    });

    expect(docs.map((doc) => doc.source_id)).toContain("tenant-managed");
  });

  it("finds nothing when only the state dir carries a skills tree", () => {
    // The inversion. Without it the case above passes just as happily against
    // a build that reads BOTH roots, which is not the fix and would index a
    // tenant's tree twice on bare metal where the two coincide.
    const tenant = makeTenant();
    writeSkill(path.join(tenant.stateDir, "skills"), "state-dir-only");

    const docs = readPlayerOneSkillDocuments({
      configPath: tenant.configPath,
      stateDir: tenant.stateDir,
      configHome: tenant.configHome,
      homeDir: tenant.homeDir,
    });

    expect(docs.map((doc) => doc.source_id)).not.toContain("state-dir-only");
  });

  it("indexes a skill once when the two roots are the same directory, as on bare metal", () => {
    const tenant = makeTenant();
    writeSkill(path.join(tenant.configHome, "skills"), "shared-root");

    const docs = readPlayerOneSkillDocuments({
      configPath: tenant.configPath,
      stateDir: tenant.configHome,
      configHome: tenant.configHome,
      homeDir: tenant.homeDir,
    });

    expect(docs.filter((doc) => doc.source_id === "shared-root")).toHaveLength(1);
  });

  it("reads the personal agents tree off the home the launcher named, not this process's", () => {
    // The indexer runs in its own container, where this process's own home is
    // some image default with no relation to the runtime's. Working it out
    // locally is the same class of mistake as deriving the skills root from the
    // state dir: it answers confidently with a directory nobody writes to.
    const tenant = makeTenant();
    writeSkill(path.join(tenant.homeDir, ".agents", "skills"), "personal-agents");

    const docs = readPlayerOneSkillDocuments({
      configPath: tenant.configPath,
      stateDir: tenant.stateDir,
      configHome: tenant.configHome,
      homeDir: tenant.homeDir,
    });

    expect(docs.map((doc) => doc.source_id)).toContain("personal-agents");
    expect(docs.map((doc) => doc.source_id)).not.toContain("ambient-agents");
  });

  it("does not read the home variable a second time behind the config's back", () => {
    // The reader used to consult the environment itself when the parameter was
    // absent, which made the variable have two readers and no owner. With the
    // ambient value pointing somewhere else entirely, only the told root may
    // appear.
    const tenant = makeTenant();
    const elsewhere = makeTenant();
    writeSkill(path.join(tenant.homeDir, ".agents", "skills"), "told-agents");
    writeSkill(path.join(elsewhere.homeDir, ".agents", "skills"), "ambient-agents");

    const saved = process.env.SEARCH_INDEXER_HOME_DIR;
    process.env.SEARCH_INDEXER_HOME_DIR = elsewhere.homeDir;
    try {
      const ids = readPlayerOneSkillDocuments({
        configPath: tenant.configPath,
        stateDir: tenant.stateDir,
        configHome: tenant.configHome,
        homeDir: tenant.homeDir,
      }).map((doc) => doc.source_id);

      expect(ids).toContain("told-agents");
      expect(ids).not.toContain("ambient-agents");
    } finally {
      if (saved === undefined) {
        delete process.env.SEARCH_INDEXER_HOME_DIR;
      } else {
        process.env.SEARCH_INDEXER_HOME_DIR = saved;
      }
    }
  });
});

describe("the config home this service is told", () => {
  it("is required, because this service owns no rule for finding one", () => {
    // The fallback that used to stand here mirrored the canon by hand: an
    // existing Easy home first, else the legacy spelling. Mirroring is how the
    // two drift, and the mirror is unreachable from a container anyway, since
    // it stats THIS process's home. `runtime/src/canon/managed-skills-dir.one-owner.test.ts`
    // pins from the other side that no such copy comes back.
    const tenant = makeTenant();
    const env = { ...tenantEnvironment(tenant) };
    delete env.SEARCH_INDEXER_PLAYER_ONE_CONFIG_HOME;

    expect(() => loadConfig(env)).toThrow(/SEARCH_INDEXER_PLAYER_ONE_CONFIG_HOME/);
  });

  it("is carried on the loaded config verbatim, so the skills reader is never handed the state dir", () => {
    const tenant = makeTenant();
    const config = loadConfig(tenantEnvironment(tenant));

    expect(config.playerOneConfigHome).toBe(tenant.configHome);
    expect(config.playerOneConfigHome).not.toBe(config.playerOneStateDir);
  });
});
