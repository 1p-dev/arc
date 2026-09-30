import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearWorkspaceSkillCachesForTest } from "../../agents/skills/workspace.js";
import type { EasyConfig } from "../../config/config.js";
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
  const managedDir = path.join(home, ".openclaw", "skills");
  const stateDir = path.join(root, "state");
  const mainWorkspace = path.join(home, ".openclaw", "workspaces", "main");
  const analystWorkspace = path.join(home, ".openclaw", "workspaces", "analyst");
  for (const dir of [managedDir, mainWorkspace, analystWorkspace, path.join(stateDir, "agents", "analyst")]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  vi.stubEnv("HOME", home);
  vi.stubEnv("EASY_HOME", "");
  vi.stubEnv("OPENCLAW_HOME", "");
  vi.stubEnv("EASY_STATE_DIR", stateDir);
  vi.stubEnv("OPENCLAW_STATE_DIR", "");
  vi.stubEnv("EASY_BUNDLED_SKILLS_DIR", path.join(root, "bundled"));
  vi.stubEnv("EASY_BUNDLED_PLUGINS_DIR", path.join(stateDir, "no-such-bundled-plugins"));
  writeSkill(managedDir, "job-worker");
  writeSkill(managedDir, "web-tools");
  fs.writeFileSync(
    path.join(stateDir, "agents", "analyst", "profile.json"),
    `${JSON.stringify({ agentId: "analyst", name: "Ada", preloadSkills: ["job-worker-analytics", "web-tools"] })}\n`,
  );
  setRuntimeConfigSnapshot({
    agents: {
      list: [
        { id: "main", default: true, workspace: mainWorkspace },
        {
          id: "analyst",
          workspace: analystWorkspace,
          skills: ["job-worker", "job-worker-analytics", "skill-catalogue-worker"],
        },
      ],
    },
  } as unknown as EasyConfig);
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

  it("leaves the field out of the instance-wide listing", async () => {
    enterTenant();

    const res = await callSkillsStatus({});

    expect(res.ok).toBe(true);
    expect(res.payload).not.toHaveProperty("unresolved");
  });
});
