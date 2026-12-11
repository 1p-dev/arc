import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveTools, TOOLS_IMPORT_EXPORT, type ResolvedToolConfig } from "player-one/plugin-sdk/tool-policy";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BUILTIN_PROFILES } from "../../runtime/src/agents/registry/builtin-profiles.js";
import {
  _resetUnknownRoleWarningsForTests,
  canonicaliseEngramAgentEntry,
  ensureOrdinaryAgentRuntimeTools,
  isCoreAgentId,
  isRetainedAgentToolPolicy,
  resolveAgentTools,
} from "../../runtime/src/agents/registry/provision.js";
import { loadToolConfigCache, setAgentToolConfig } from "../../runtime/src/agents/tools/registry/agent-tool-config.js";

/**
 * CHUNK 13 PIN -- the provisioning RESOLUTION contract, characterised against
 * the plugin implementation where it currently sits, before anything moves.
 *
 * `resolveAgentTools` is the single resolution path for the boot sweep, the
 * `agent.tools.set` RPC and every future writer, so what it decides IS the
 * tool surface an agent boots with. The three guards below each exist because
 * losing them was an incident:
 *
 *  - sandbox pins the `support` group no matter what role, stored override or
 *    profile the entry carries (the host.example.com 2026-04-18 class: a vestigial
 *    `sandbox: {mode:"off"}` and a worker inference between them rewrote main
 *    onto the support surface on every boot; and its mirror, a sandboxed agent
 *    broadened to `workspace_delete` / `oc_sessions_spawn` by the same sweep).
 *  - Engram is reserved: neither a stored override nor a dynamic tool may
 *    widen its run-scoped wrapper surface.
 *  - `isRetainedAgentToolPolicy` is what stopped #588 -- the sweep rewriting a
 *    hand-authored `{"tools":{"allow":["read"]}}` into a coding profile plus a
 *    104-name alsoAllow forty seconds after boot.
 *
 * `canonicaliseEngramAgentEntry` is pinned for IDEMPOTENCY specifically: it is
 * the gate on the boot config write that verify-09 caught firing on every boot
 * on mai ("restored Engram's canonical system configuration", twice, deploy
 * #9). Whether it can return `false` for an already-canonical entry is the
 * whole question, so it is asked directly here rather than inferred from a
 * write count.
 */

let stateDir: string;
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lane13-provision-"));
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "HOME", "USERPROFILE"]) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  process.env.HOME = stateDir;
  process.env.USERPROFILE = stateDir;
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, "{}\n", "utf-8");
  // The stored-override cache is a process-global (resolveGlobalSingleton), so
  // a case that seeds one must not leak into the next: reload it from the
  // fresh, empty state dir every time.
  loadToolConfigCache();
  _resetUnknownRoleWarningsForTests();
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("resolveAgentTools: which group an agent is resolved onto", () => {
  it("pins a sandboxed agent to the support group whatever role it is given", () => {
    const asWorker = resolveAgentTools("jailed", "worker", false, true);
    const asCoordinator = resolveAgentTools("jailed", "coordinator", false, true);
    const asDefault = resolveAgentTools("jailed", "worker", true, true);
    expect(asCoordinator).toEqual(asWorker);
    expect(asDefault).toEqual(asWorker);
    // Support is the only group that emits a bare exclusive `allow`.
    expect(asWorker.profile).toBeUndefined();
    expect(Array.isArray(asWorker.allow)).toBe(true);
  });

  it("unions the jail floor into the sandboxed agent's exclusive allow, sorted", () => {
    // Construction INTERSECTS the top-level allow with the jail policy, so a
    // floor name missing from the top-level allow is stripped before it ever
    // reaches the model even though the invoke gate would permit it.
    const resolved = resolveAgentTools("jailed", "worker", false, true);
    const support = resolveTools("support");
    const jailAllow = support.sandbox?.tools?.allow ?? [];
    expect(jailAllow.length).toBeGreaterThan(0);
    for (const name of jailAllow) expect(resolved.allow).toContain(name);
    expect(resolved.allow).toEqual([...(resolved.allow ?? [])].sort());
  });

  it("ignores a stored operator override for a sandboxed agent", async () => {
    await setAgentToolConfig("jailed", { group: "worker", alsoAllow: ["exec"] });
    const resolved = resolveAgentTools("jailed", "worker", false, true);
    expect(resolved).toEqual(resolveAgentTools("never-stored", "worker", false, true));
    expect(resolved.profile).toBeUndefined();
  });

  it("gives Engram the reserved engram group, by id and by role", () => {
    const engram = resolveTools("engram");
    expect(resolveAgentTools("engram", "worker", false)).toEqual(engram);
    expect(resolveAgentTools("something-else", "engram", false)).toEqual(engram);
  });

  it("lets a stored group beat the role default", async () => {
    expect(resolveAgentTools("ada", "worker", false)).toEqual(resolveTools("worker"));
    await setAgentToolConfig("ada", { group: "coordinator" });
    expect(resolveAgentTools("ada", "worker", false)).toEqual(resolveTools("coordinator"));
  });

  it("layers the stored alsoAllow/deny onto the stored group", async () => {
    await setAgentToolConfig("ada", { group: "worker", alsoAllow: ["exec"], deny: ["read"] });
    const resolved = resolveAgentTools("ada", "worker", false);
    expect(resolved).toEqual(resolveTools("worker", { alsoAllow: ["exec"], deny: ["read"] }));
    expect(resolved.deny).toContain("read");
  });

  it("resolves the default agent onto main, and a coordinator role onto coordinator", () => {
    expect(resolveAgentTools("whoever", "worker", true)).toEqual(resolveTools("main"));
    expect(resolveAgentTools("whoever", "coordinator", false)).toEqual(resolveTools("coordinator"));
    expect(resolveAgentTools("passthrough", "passthrough", false)).toEqual(resolveTools("passthrough"));
  });

  it("resolves an ordinary agent onto worker", () => {
    expect(resolveAgentTools("ada", "worker", false)).toEqual(resolveTools("worker"));
  });

  it("gives the shipped general worker backup_status with import-export while keeping oc_cron main-only", () => {
    const general = BUILTIN_PROFILES.find((p) => p.agentId === "general");
    expect(general?.role).toBe("worker");
    if (!general || general.role !== "worker") {
      throw new Error("expected builtin general profile with role worker");
    }
    const resolved = resolveAgentTools(general.agentId, general.role, false);
    const generalTools = [...(resolved.allow ?? []), ...(resolved.alsoAllow ?? [])];
    expect(generalTools).toContain("backup_status");
    expect(generalTools).toEqual(expect.arrayContaining([...TOOLS_IMPORT_EXPORT]));
    expect(generalTools).not.toContain("oc_cron");

    const main = resolveAgentTools("main", "worker", true);
    expect([...(main.allow ?? []), ...(main.alsoAllow ?? [])]).toContain("oc_cron");

    const jailed = resolveAgentTools("jailed", "worker", false, true);
    expect([...(jailed.allow ?? []), ...(jailed.alsoAllow ?? [])]).not.toContain("backup_status");
  });
});

describe("isRetainedAgentToolPolicy: what the sweep must not rewrite", () => {
  const supportResolved = resolveTools("support");

  it("keeps an explicit minimal profile", () => {
    expect(isRetainedAgentToolPolicy({ profile: "minimal" }, "ada", false)).toBe(true);
  });

  it("keeps a hand-authored exclusive allowlist (the #588 shape)", () => {
    expect(isRetainedAgentToolPolicy({ allow: ["read"] }, "ada", false)).toBe(true);
  });

  it("does NOT keep a resolved support policy left over from un-sandboxing", () => {
    // Otherwise un-sandboxing an agent would strand it on the support surface
    // for ever, because the sweep would never touch it again.
    expect(isRetainedAgentToolPolicy(supportResolved, "ada", false)).toBe(false);
  });

  it("does NOT keep anything for a sandboxed agent", () => {
    expect(isRetainedAgentToolPolicy({ profile: "minimal" }, "ada", true)).toBe(false);
    expect(isRetainedAgentToolPolicy({ allow: ["read"] }, "ada", true)).toBe(false);
  });

  it("does NOT keep anything for the two reserved agents", () => {
    expect(isRetainedAgentToolPolicy({ profile: "minimal" }, "passthrough", false)).toBe(false);
    expect(isRetainedAgentToolPolicy({ profile: "minimal" }, "engram", false)).toBe(false);
  });

  it("does NOT keep an ordinary profile-backed policy", () => {
    expect(isRetainedAgentToolPolicy(resolveTools("worker"), "ada", false)).toBe(false);
    expect(isRetainedAgentToolPolicy({}, "ada", false)).toBe(false);
    expect(isRetainedAgentToolPolicy({ allow: [] }, "ada", false)).toBe(false);
  });
});

describe("ensureOrdinaryAgentRuntimeTools: restoring progressive disclosure", () => {
  it("adds tools_load and teammate to a profile-backed policy", () => {
    const next = ensureOrdinaryAgentRuntimeTools({ profile: "coding", alsoAllow: ["read"] }, "ada", false);
    expect(next.alsoAllow).toEqual(["read", "tools_load", "teammate"]);
  });

  it("adds only tools_load to an exclusive allowlist that never had teammate", () => {
    // An exclusive allowlist is a public/support agent: team chat stays out
    // unless it was explicitly granted.
    const next = ensureOrdinaryAgentRuntimeTools({ allow: ["read"] }, "ada", false);
    expect(next.allow).toEqual(["read", "tools_load"]);
    expect(next.alsoAllow).toBeUndefined();
  });

  it("keeps teammate on an exclusive allowlist that already granted it", () => {
    const next = ensureOrdinaryAgentRuntimeTools({ allow: ["read", "teammate"] }, "ada", false);
    expect(next.allow).toEqual(["read", "teammate", "tools_load"]);
  });

  it("lifts a deny of the two required names rather than leaving them shadowed", () => {
    const next = ensureOrdinaryAgentRuntimeTools(
      { profile: "coding", alsoAllow: [], deny: ["tools_load", "teammate", "exec"] },
      "ada",
      false,
    );
    expect(next.deny).toEqual(["exec"]);
    expect(next.alsoAllow).toEqual(["tools_load", "teammate"]);
  });

  it("returns the SAME object when nothing is missing", () => {
    const tools: ResolvedToolConfig = {
      profile: "coding",
      alsoAllow: ["tools_load", "teammate"],
    };
    expect(ensureOrdinaryAgentRuntimeTools(tools, "ada", false)).toBe(tools);
  });

  it("leaves sandboxed, reserved and deny-all agents untouched", () => {
    const tools: ResolvedToolConfig = { profile: "coding", alsoAllow: [] };
    expect(ensureOrdinaryAgentRuntimeTools(tools, "ada", true)).toBe(tools);
    expect(ensureOrdinaryAgentRuntimeTools(tools, "passthrough", false)).toBe(tools);
    expect(ensureOrdinaryAgentRuntimeTools(tools, "engram", false)).toBe(tools);
    expect(ensureOrdinaryAgentRuntimeTools(tools, "", false)).toBe(tools);
    const denyAll: ResolvedToolConfig = { deny: ["*"] };
    expect(ensureOrdinaryAgentRuntimeTools(denyAll, "ada", false)).toBe(denyAll);
  });
});

describe("canonicaliseEngramAgentEntry", () => {
  const params = () => ({
    workspace: "/ws/engram",
    agentDir: "/agents/engram",
    tools: resolveTools("engram"),
  });

  function legacyEntry(): Record<string, any> {
    return {
      id: "engram",
      name: "Memory",
      workspace: "/ws/engram",
      agentDir: "/agents/engram",
      skills: ["nano-todo"],
      model: "some-model",
      emoji: "\u{1F4DA}",
      identity: { name: "Memory", emoji: "\u{1F4DA}", avatar: "avatar.webp", extra: 1 },
      tools: { profile: "coding" },
    };
  }

  it("repairs a legacy entry to the minimal canonical shape, with no name or identity: its card has those", () => {
    const entry = legacyEntry();
    expect(canonicaliseEngramAgentEntry(entry, params())).toBe(true);
    expect(Object.keys(entry).sort()).toEqual(["agentDir", "id", "skills", "tools", "workspace"]);
    expect(entry.skills).toEqual([]);
    expect(entry).not.toHaveProperty("identity");
    expect(entry.tools).toEqual(resolveTools("engram"));
  });

  it("IS idempotent: a second pass over its own output reports no change", () => {
    // The gate on the boot config write. If this ever returns true for an
    // already-canonical entry, every boot logs "restored Engram's canonical
    // system configuration" and rewrites 1p.json for nothing --
    // exactly what verify-09 saw on mai at deploy #9.
    const entry = legacyEntry();
    expect(canonicaliseEngramAgentEntry(entry, params())).toBe(true);
    expect(canonicaliseEngramAgentEntry(entry, params())).toBe(false);
    expect(canonicaliseEngramAgentEntry(entry, params())).toBe(false);
  });

  it("reports a change for each field it owns, one at a time", () => {
    for (const mutate of [
      (e: Record<string, any>) => {
        e.name = "Nope";
      },
      (e: Record<string, any>) => {
        e.workspace = "/elsewhere";
      },
      (e: Record<string, any>) => {
        e.agentDir = "/elsewhere";
      },
      (e: Record<string, any>) => {
        e.skills = ["nano-todo"];
      },
      (e: Record<string, any>) => {
        e.tools = { profile: "coding" };
      },
      (e: Record<string, any>) => {
        e.identity = { name: "Nope", emoji: "x", avatar: "a.webp" };
      },
      (e: Record<string, any>) => {
        e.model = "sneaked-in";
      },
    ]) {
      const entry = legacyEntry();
      canonicaliseEngramAgentEntry(entry, params());
      mutate(entry);
      expect(canonicaliseEngramAgentEntry(entry, params())).toBe(true);
      expect(canonicaliseEngramAgentEntry(entry, params())).toBe(false);
    }
  });
});

describe("isCoreAgentId", () => {
  it("names the boot-provisioned agents and nothing else", () => {
    // These re-create on every boot, so `agent_delete` refuses them: a
    // deletion that silently resurrects is worse than a refusal.
    expect(isCoreAgentId("coordinator")).toBe(true);
    expect(isCoreAgentId("passthrough")).toBe(true);
    expect(isCoreAgentId("engram")).toBe(true);
    // `main` is Player One's own default slot, not a CORE_AGENTS row.
    expect(isCoreAgentId("main")).toBe(false);
    expect(isCoreAgentId("ada")).toBe(false);
  });
});
