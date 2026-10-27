import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nameAgentsForTests, useAgentCardStoreForTests } from "../../test/helpers/agent-cards.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  briefFromProfile,
  clearAgentProfileCache,
  getAgentRegistryRecord,
  loadAgentRegistry,
  readAgentProfile,
} from "./agent-registry.js";

let stateDir: string;
let env: NodeJS.ProcessEnv;

function writeProfile(agentId: string, profile: Record<string, unknown> | string): void {
  const dir = path.join(stateDir, "agents", agentId);
  fs.mkdirSync(dir, { recursive: true });
  const body = typeof profile === "string" ? profile : JSON.stringify(profile, null, 2);
  fs.writeFileSync(path.join(dir, "profile.json"), `${body}\n`, "utf-8");
}

/** Advance a profile's mtime so a rewrite is unambiguously newer, mirroring a
 *  write from another process. */
function touchProfile(agentId: string): void {
  const file = path.join(stateDir, "agents", agentId, "profile.json");
  const future = new Date(Date.now() + 5_000);
  fs.utimesSync(file, future, future);
}

/** `sandbox` is typed as it is on disk -- the config block, not a boolean.
 *  Typing it `sandbox?: boolean` is why no test here ever handed the registry
 *  the real shape, and why `!!entry.sandbox` survived (issue #649). */
function cfgWith(...ids: Array<{ id: string; name?: string; sandbox?: Record<string, unknown> }>): PlayerOneConfig {
  return { agents: { list: ids } } as PlayerOneConfig;
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-registry-"));
  env = { PLAYER_ONE_STATE_DIR: stateDir, PLAYER_ONE_TEST_FAST: "1" };
  clearAgentProfileCache();
});

afterEach(() => {
  clearAgentProfileCache();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

useAgentCardStoreForTests();

describe("registration authority", () => {
  it("never admits an agent that only has a profile on disk", () => {
    writeProfile("ghost", { agentId: "ghost", name: "Ghost", role: "worker" });

    const registry = loadAgentRegistry(cfgWith({ id: "main" }), { env });

    expect([...registry.keys()]).toEqual(["main"]);
  });

  it("lists a registered agent that carries no profile, by its card's name", () => {
    nameAgentsForTests({ main: "Mai" });
    const registry = loadAgentRegistry(cfgWith({ id: "main", name: "Mai" }), { env });

    expect(registry.get("main")).toMatchObject({
      agentId: "main",
      name: "Mai",
      profile: null,
      brief: "",
      sandbox: false,
    });
  });

  it("attaches a profile to a registered agent", () => {
    writeProfile("wanda", {
      agentId: "wanda",
      name: "Wanda",
      domain: "travel",
      role: "worker",
      strengths: "Plans trips end to end. Books nothing without asking.",
    });

    const record = loadAgentRegistry(cfgWith({ id: "wanda", name: "Wanda" }), { env }).get("wanda");

    expect(record).toMatchObject({
      role: "worker",
      domain: "travel",
      brief: "Plans trips end to end.",
    });
  });

  it("ignores a profile whose agentId disagrees with its directory", () => {
    writeProfile("wanda", { agentId: "dina", name: "Dina", role: "worker" });

    expect(readAgentProfile("wanda", env)).toBeNull();
  });

  it("keeps the agent listed when its profile is malformed", () => {
    writeProfile("wanda", "{ not json");

    const record = loadAgentRegistry(cfgWith({ id: "wanda", name: "Wanda" }), { env }).get("wanda");

    expect(record).toMatchObject({ agentId: "wanda", profile: null, brief: "" });
  });

  it("carries the sandbox flag from the registration entry", () => {
    const registry = loadAgentRegistry(cfgWith({ id: "concierge", sandbox: { mode: "all" } }), {
      env,
    });

    expect(registry.get("concierge")?.sandbox).toBe(true);
  });

  it("classifies every sandbox block shape by its mode, not by its presence", () => {
    // Issue #649. `{mode: "off"}` is the explicit opt-OUT marker, so it has to
    // land exactly where an absent key lands. Read as one table so a failure
    // names every shape that moved.
    const registry = loadAgentRegistry(
      cfgWith(
        { id: "plain" },
        { id: "offblock", sandbox: { mode: "off" } },
        { id: "noneblock", sandbox: { mode: "none" } },
        { id: "disabledblock", sandbox: { mode: "disabled" } },
        { id: "emptyblock", sandbox: {} },
        { id: "jailed", sandbox: { mode: "all" } },
        { id: "nonmain", sandbox: { mode: "non-main" } },
      ),
      { env },
    );

    expect(Object.fromEntries([...registry.entries()].map(([id, record]) => [id, record.sandbox]))).toEqual({
      plain: false,
      offblock: false,
      noneblock: false,
      disabledblock: false,
      // Legacy no-mode block: still active, deliberately. Also the control
      // that the fix did not simply turn the flag off for every block.
      emptyblock: true,
      jailed: true,
      nonmain: true,
    });
  });
});

describe("cache invalidation", () => {
  it("picks up a profile written after the first read", () => {
    expect(readAgentProfile("wanda", env)).toBeNull();

    writeProfile("wanda", { agentId: "wanda", name: "Wanda", role: "worker" });

    expect(readAgentProfile("wanda", env)?.role).toBe("worker");
  });

  it("picks up an out-of-process rewrite without an explicit clear", () => {
    writeProfile("wanda", { agentId: "wanda", name: "Wanda", domain: "travel" });
    expect(readAgentProfile("wanda", env)?.domain).toBe("travel");

    writeProfile("wanda", { agentId: "wanda", name: "Wanda", domain: "logistics" });
    touchProfile("wanda");

    expect(readAgentProfile("wanda", env)?.domain).toBe("logistics");
  });

  it("picks up a deleted profile", () => {
    writeProfile("wanda", { agentId: "wanda", name: "Wanda" });
    expect(readAgentProfile("wanda", env)).not.toBeNull();

    fs.rmSync(path.join(stateDir, "agents", "wanda", "profile.json"));

    expect(readAgentProfile("wanda", env)).toBeNull();
  });

  it("re-reads after an explicit clear", () => {
    writeProfile("wanda", { agentId: "wanda", name: "Wanda", domain: "travel" });
    expect(readAgentProfile("wanda", env)?.domain).toBe("travel");

    writeProfile("wanda", { agentId: "wanda", name: "Wanda", domain: "logistics" });
    clearAgentProfileCache("wanda");

    expect(readAgentProfile("wanda", env)?.domain).toBe("logistics");
  });
});

describe("cache keying", () => {
  it("re-reads a same-size edit whose mtime was restored, as a backup tool would", () => {
    // rsync -a / cp -p / tar -x all restore mtime after writing. Paired with a
    // same-length field edit (travel -> office) the file looks untouched to a
    // size+mtime check at the granularity those tools preserve.
    writeProfile("wanda", { agentId: "wanda", domain: "travel" });
    const file = path.join(stateDir, "agents", "wanda", "profile.json");
    const original = fs.statSync(file);
    expect(readAgentProfile("wanda", env)?.domain).toBe("travel");

    writeProfile("wanda", { agentId: "wanda", domain: "office" });
    fs.utimesSync(file, original.atime, original.mtime);
    const restored = fs.statSync(file);
    // utimesSync only carries millisecond precision, so the restored stamp is
    // within a millisecond of the original -- i.e. indistinguishable to any
    // filesystem or tool with coarser granularity than that.
    expect(Math.abs(restored.mtimeMs - original.mtimeMs)).toBeLessThan(2);
    expect(restored.size).toBe(original.size);

    expect(readAgentProfile("wanda", env)?.domain).toBe("office");
  });

  it("re-reads an atomic replace that preserves mtime and size", () => {
    // The inode check carries this one: a tmp-file + rename swap can land with
    // the previous file's exact mtime and an identical size.
    writeProfile("wanda", { agentId: "wanda", domain: "travel" });
    const file = path.join(stateDir, "agents", "wanda", "profile.json");
    const original = fs.statSync(file);
    expect(readAgentProfile("wanda", env)?.domain).toBe("travel");

    const staged = `${file}.tmp`;
    fs.writeFileSync(staged, `${JSON.stringify({ agentId: "wanda", domain: "office" }, null, 2)}\n`);
    fs.utimesSync(staged, original.atime, original.mtime);
    fs.renameSync(staged, file);
    const replaced = fs.statSync(file);
    expect(replaced.size).toBe(original.size);
    expect(replaced.ino).not.toBe(original.ino);

    expect(readAgentProfile("wanda", env)?.domain).toBe("office");
  });

  it("does not let one state dir serve another's profile for the same id", () => {
    const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-registry-b-"));
    const otherEnv = { PLAYER_ONE_STATE_DIR: otherDir, PLAYER_ONE_TEST_FAST: "1" };
    try {
      writeProfile("wanda", { agentId: "wanda", domain: "tenant-a" });
      const otherAgentDir = path.join(otherDir, "agents", "wanda");
      fs.mkdirSync(otherAgentDir, { recursive: true });
      fs.writeFileSync(
        path.join(otherAgentDir, "profile.json"),
        JSON.stringify({ agentId: "wanda", domain: "tenant-b" }),
        "utf-8",
      );

      expect(readAgentProfile("wanda", env)?.domain).toBe("tenant-a");
      expect(readAgentProfile("wanda", otherEnv)?.domain).toBe("tenant-b");
      expect(readAgentProfile("wanda", env)?.domain).toBe("tenant-a");
    } finally {
      fs.rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it("clears every state dir for an agent, and everything with no argument", () => {
    writeProfile("wanda", { agentId: "wanda", domain: "travel" });
    writeProfile("dina", { agentId: "dina", domain: "legal" });
    expect(readAgentProfile("wanda", env)?.domain).toBe("travel");
    expect(readAgentProfile("dina", env)?.domain).toBe("legal");

    clearAgentProfileCache("wanda");
    clearAgentProfileCache();

    expect(readAgentProfile("wanda", env)?.domain).toBe("travel");
    expect(readAgentProfile("dina", env)?.domain).toBe("legal");
  });
});

describe("admission is listAgentIds, not the raw array", () => {
  it("does not let a malformed entry overwrite main", () => {
    // An entry with no id normalises to "main"; iterating the raw array would
    // hand main another agent's name, workspace and tools.
    nameAgentsForTests({ main: "Mai" });
    const cfg = {
      agents: { list: [{ id: "main", name: "Mai" }, { name: "Broken" }] },
    } as PlayerOneConfig;

    const registry = loadAgentRegistry(cfg, { env });

    expect([...registry.keys()]).toEqual(["main"]);
    expect(registry.get("main")?.name).toBe("Mai");
  });

  it("rejects a non-canonical id", () => {
    const cfg = { agents: { list: [{ id: "Wanda" }] } } as PlayerOneConfig;

    expect([...loadAgentRegistry(cfg, { env }).keys()]).toEqual([]);
  });

  it("keeps the first of duplicate ids", () => {
    const cfg = {
      agents: {
        list: [
          { id: "w", name: "First" },
          { id: "w", name: "Second" },
        ],
      },
    } as PlayerOneConfig;

    expect(loadAgentRegistry(cfg, { env }).get("w")?.entry.name).toBe("First");
  });

  it("keeps the platform's bootstrap main for an empty list", () => {
    const registry = loadAgentRegistry({ agents: { list: [] } } as PlayerOneConfig, { env });

    expect([...registry.keys()]).toEqual(["main"]);
  });

  it("getAgentRegistryRecord refuses an unregistered id", () => {
    writeProfile("ghost", { agentId: "ghost", name: "Ghost" });
    const cfg = cfgWith({ id: "main" });

    expect(getAgentRegistryRecord(cfg, "ghost", { env })).toBeNull();
    expect(getAgentRegistryRecord(cfg, "main", { env })?.agentId).toBe("main");
  });
});

describe("briefFromProfile", () => {
  it("returns the first sentence", () => {
    expect(
      briefFromProfile({
        agentId: "dina",
        strengths: "Reviews commercial contracts clause by clause. Does NOT give legal advice.",
      }),
    ).toBe("Reviews commercial contracts clause by clause.");
  });

  it("collapses the multi-line prose profiles carry", () => {
    expect(briefFromProfile({ agentId: "wanda", strengths: "Plans trips\nend to end.\nBooks nothing." })).toBe(
      "Plans trips end to end.",
    );
  });

  it("truncates a long first sentence on a word boundary", () => {
    const brief = briefFromProfile({ agentId: "x", strengths: `${"word ".repeat(60)}end.` }, 40);

    expect(brief.length).toBeLessThanOrEqual(43);
    expect(brief.endsWith("...")).toBe(true);
    expect(brief).not.toContain("wor.");
  });

  it("falls back to description and tolerates an empty profile", () => {
    expect(briefFromProfile({ agentId: "x", description: "Does a thing." })).toBe("Does a thing.");
    expect(briefFromProfile(null)).toBe("");
  });

  it("falls back to description when strengths is an empty string", () => {
    // persistAgentProfile declares strengths required, so a profile forged
    // without strengths text stores "" rather than omitting the key.
    expect(briefFromProfile({ agentId: "x", strengths: "", description: "Does a thing." })).toBe("Does a thing.");
  });

  it("does not end the sentence on an abbreviation", () => {
    expect(briefFromProfile({ agentId: "x", strengths: "Handles U.S. tax filings. Nothing else." })).toBe(
      "Handles U.S. tax filings.",
    );
    expect(briefFromProfile({ agentId: "x", strengths: "Runs e.g. migrations and backups. Not more." })).toBe(
      "Runs e.g. migrations and backups.",
    );
    expect(briefFromProfile({ agentId: "x", strengths: "Dr. Chen reviews protocols. Not more." })).toBe(
      "Dr. Chen reviews protocols.",
    );
  });

  it("ends on ! and ?", () => {
    expect(briefFromProfile({ agentId: "x", strengths: "Ships fast! Then rests." })).toBe("Ships fast!");
    expect(briefFromProfile({ agentId: "x", strengths: "Why not? Because." })).toBe("Why not?");
  });

  it("never exceeds maxChars, ellipsis included", () => {
    for (const maxChars of [4, 12, 40, 140]) {
      const brief = briefFromProfile({ agentId: "x", strengths: `${"word ".repeat(80)}end.` }, maxChars);
      expect(brief.length).toBeLessThanOrEqual(maxChars);
    }
  });

  it("does not split a surrogate pair", () => {
    const brief = briefFromProfile({ agentId: "x", strengths: `${"a".repeat(139)}👩 more.` }, 140);

    expect(brief).not.toMatch(/[\uD800-\uDBFF]$/);
    expect(brief.endsWith("...")).toBe(true);
  });
});

describe("reserved system agent identity", () => {
  it("pins the relay's role even when its card claims worker", () => {
    writeProfile("passthrough", { agentId: "passthrough", role: "worker", domain: "general" });

    const record = loadAgentRegistry(cfgWith({ id: "passthrough" }), { env }).get("passthrough");

    expect(record?.role).toBe("passthrough");
  });

  it("pins the memory agent's role", () => {
    writeProfile("engram", { agentId: "engram", role: "worker" });

    expect(loadAgentRegistry(cfgWith({ id: "engram" }), { env }).get("engram")?.role).toBe("engram");
  });

  it("leaves ordinary agents' roles to their card", () => {
    writeProfile("wanda", { agentId: "wanda", role: "worker" });

    expect(loadAgentRegistry(cfgWith({ id: "wanda" }), { env }).get("wanda")?.role).toBe("worker");
  });
});
