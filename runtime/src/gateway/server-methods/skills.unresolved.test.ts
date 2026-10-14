import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearWorkspaceSkillCachesForTest } from "../../agents/skills/workspace.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { skillsHandlers } from "./skills.js";

/**
 * `skills.status` for one agent names the skills it declares that resolve to
 * nothing (#899). The listing is built from what exists, so a declared name
 * with no body was simply absent from it and the agent looked complete. The
 * handler is called as the server dispatches it, over a real tenant-shaped
 * tree; only the config snapshot is supplied, as a running gateway supplies it.
 */

type Unresolved = { name: string; declaredIn: string[] };
type StatusPayload = { skills?: Array<{ name?: string }>; unresolved?: Unresolved[] };

const tempRoots: string[] = [];

function writeSkill(root: string, name: string): void {
  fs.mkdirSync(path.join(root, name), { recursive: true });
  fs.writeFileSync(path.join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}.\n---\n\nBody.\n`);
}

async function callSkillsStatus(params: Record<string, unknown>): Promise<{ ok: boolean; payload?: StatusPayload }> {
  const handler = skillsHandlers["skills.status"];
  if (!handler) {
    throw new Error("skills.status handler is unavailable");
  }
  let result: { ok: boolean; payload?: StatusPayload } | undefined;
  await Promise.resolve(
    handler({
      req: { type: "req", id: crypto.randomUUID(), method: "skills.status" },
      params,
      client: null,
      isWebchatConnect: () => false,
      respond: (ok, payload) => {
        result = { ok, payload: payload as StatusPayload };
      },
      context: {} as never,
    }),
  );
  expect(result, "the handler responded").toBeDefined();
  return result as { ok: boolean; payload?: StatusPayload };
}

function enterTenant() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skills-status-unresolved-"));
  tempRoots.push(root);
  const home = path.join(root, "home");
  const managedDir = path.join(home, ".1p", "skills");
  const stateDir = path.join(root, "state");
  const mainWorkspace = path.join(home, ".1p", "workspaces", "main");
  const analystWorkspace = path.join(home, ".1p", "workspaces", "analyst");
  const jailedWorkspace = path.join(home, ".1p", "workspaces", "jailed");
  const remoteWorkspace = path.join(home, ".1p", "workspaces", "remote");
  for (const dir of [
    managedDir,
    mainWorkspace,
    analystWorkspace,
    jailedWorkspace,
    remoteWorkspace,
    path.join(stateDir, "agents", "analyst"),
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  vi.stubEnv("HOME", home);
  vi.stubEnv("PLAYER_ONE_HOME", "");
  vi.stubEnv("PLAYER_ONE_HOME", "");
  vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
  vi.stubEnv("PLAYER_ONE_STATE_DIR", "");
  vi.stubEnv("PLAYER_ONE_BUNDLED_SKILLS_DIR", path.join(root, "bundled"));
  vi.stubEnv("PLAYER_ONE_BUNDLED_PLUGINS_DIR", path.join(stateDir, "no-such-bundled-plugins"));
  writeSkill(managedDir, "job-worker");
  writeSkill(managedDir, "web-tools");
  // The jail's kernel ships in the sandbox role tree.
  writeSkill(path.join(home, ".1p", "skills-sandbox"), "sandbox-agent-core");
  fs.writeFileSync(
    path.join(stateDir, "agents", "analyst", "profile.json"),
    `${JSON.stringify({ agentId: "analyst", name: "Ada", preloadSkills: ["job-worker-analytics", "web-tools"] })}\n`,
  );
  const config = {
    agents: {
      list: [
        { id: "main", default: true, workspace: mainWorkspace },
        {
          id: "analyst",
          workspace: analystWorkspace,
          skills: ["job-worker", "job-worker-analytics", "skill-catalogue-worker"],
        },
        {
          id: "jailed",
          workspace: jailedWorkspace,
          sandbox: { mode: "all" },
          skills: ["job-worker-support"],
        },
        // An agent whose turns run on another instance.
        { id: "remote", workspace: remoteWorkspace, runtime: { type: "a2a" }, skills: ["job-worker-analytics"] },
      ],
    },
  };
  // The runtime snapshot is what the handler reads; the file is what the
  // principal projection reads (sandboxed, local, or none here).
  const configPath = path.join(stateDir, "1p.json");
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", configPath);
  vi.stubEnv("PLAYER_ONE_CONFIG_PATH", "");
  setRuntimeConfigSnapshot(config as unknown as PlayerOneConfig);
}

afterEach(() => {
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
  clearWorkspaceSkillCachesForTest();
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("skills.status for one agent", () => {
  it("names each declared skill that resolves to nothing, with where it is declared", async () => {
    enterTenant();

    const res = await callSkillsStatus({ agentId: "analyst" });

    expect(res.ok).toBe(true);
    const unresolved = res.payload?.unresolved ?? [];
    expect(unresolved).toContainEqual({ name: "job-worker-analytics", declaredIn: ["skills", "preloadSkills"] });
    expect(unresolved).toContainEqual({ name: "skill-catalogue-worker", declaredIn: ["skills"] });
    const names = unresolved.map((entry) => entry.name);
    expect(names).not.toContain("job-worker");
    expect(names).not.toContain("web-tools");
  });

  it("resolves a sandboxed agent against the trees its force-load reads, its kernel included", async () => {
    enterTenant();

    const res = await callSkillsStatus({ agentId: "jailed" });

    expect(res.ok).toBe(true);
    const unresolved = res.payload?.unresolved ?? [];
    expect(unresolved).toContainEqual({ name: "job-worker-support", declaredIn: ["skills"] });
    const names = unresolved.map((entry) => entry.name);
    // Its kernel is declared, and found in the sandbox role tree.
    expect(names).not.toContain("sandbox-agent-core");
    // It is given the jail's set, not the nano baseline a local worker gets
    // (which this fixture does not ship, so a local agent reports it missing).
    expect(names).not.toContain("nano-loop");
  });

  it("reports nothing for an agent whose turns run on another instance", async () => {
    enterTenant();

    const res = await callSkillsStatus({ agentId: "remote" });

    expect(res.ok).toBe(true);
    expect(res.payload?.unresolved).toEqual([]);
  });

  it("leaves the field out of the instance-wide listing", async () => {
    enterTenant();

    const res = await callSkillsStatus({});

    expect(res.ok).toBe(true);
    expect(res.payload).not.toHaveProperty("unresolved");
  });
});
