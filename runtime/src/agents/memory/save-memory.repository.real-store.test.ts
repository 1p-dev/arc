/**
 * `save_memory` and a repository space, through the tool and the real stores
 * (T-179ebcb758ad, the planner's live test of 2026-11-24, finding 3). Linked
 * with manage, a repository space is listed by `{}` with its repository, its
 * branch and the `repository-memory` skill, and its ref (or an older name)
 * as `target_slug` gives its save line. Linked with use, it is refused as
 * `write_access_denied` naming the space by its ref and saying why, never
 * `system_not_found` with an old-style `manual-fold:` slug. A caller offered no connected memory at
 * all (a sandbox, no agent identity, links that could not be read), or a
 * memory not linked to its project, gets the unknown-name answer, with one
 * fixed line that names no memory where it is the caller (review of #223).
 * Only the network, the vault, the agent's sandbox check and, in one test,
 * the links' read are stood in for.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const REPO_PROJECT = "5f0c2a9e-3b1d-4c7a-9e2f-8a6b4d1c0e7f";
const principal = vi.hoisted(() => ({ local: true, policiesFail: false }));

vi.mock("../../knowledge/memory-system-access-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../knowledge/memory-system-access-store.js")>();
  return {
    ...actual,
    resolveMemorySystemScopePolicies: (projectId?: string) => {
      if (principal.policiesFail) {
        throw new Error("database is locked");
      }
      return actual.resolveMemorySystemScopePolicies(projectId);
    },
  };
});

vi.mock("../../knowledge/fold-source-credentials.js", () => ({
  linkFoldSourceCredential: async () => ({ grantCreated: true }),
  revokeFoldSourceCredentialGrant: async () => true,
  withFoldSourceCredential: async (_id: string, _ref: unknown, _project: unknown, use: (token: string) => unknown) =>
    use("test-token"),
  hasFoldSourceCredential: async () => true,
  listFoldSourceCredentialIds: async () => new Set<string>(),
  deleteFoldSourceCredential: async () => true,
  readFoldSourceCredentialItem: async () => null,
}));

vi.mock("../../knowledge/fold-client.js", async (importOriginal) => {
  const projects = [
    {
      id: "5f0c2a9e-3b1d-4c7a-9e2f-8a6b4d1c0e7f",
      slug: "arc",
      name: "Arc",
      description: "",
      provider: "github",
      root_path: "/data/repos/arc",
      remote_owner: "example-org",
      remote_repo: "arc",
      remote_branch: "main",
    },
  ];
  return {
    ...(await importOriginal<typeof import("../../knowledge/fold-client.js")>()),
    FoldClient: class {
      async getProject() {
        return projects[0];
      }
      async listProjects() {
        return { projects, total: projects.length };
      }
      async deleteProject() {}
    },
  };
});

vi.mock("../../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/policy/local-resource-principal.js")>()),
  agentHasLocalResourcePrincipal: () => principal.local,
}));

const { closeOrchestrationDb, setOrchestrationDbPathForTests } =
  await import("../../player-one-db/orchestration-store.js");
const { closePlayerOneDb, setPlayerOneDbPathForTests } = await import("../../player-one-db/database.js");
const { createProject, setSystemAgentIds } = await import("../../projects/store.js");
const { ensureContextSourceStoreReady } = await import("../../context-sources/service.js");
const { saveStoredMemoryAccount } = await import("../../memory-providers/accounts/store.js");
const { connectMemory } = await import("../../memory-providers/accounts/memories.js");
const { createSaveMemoryTool } = await import("./save-memory.js");

let scratch = "";

beforeEach(() => {
  principal.local = true;
  principal.policiesFail = false;
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "save-memory-repository-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(scratch, "state"));
  setOrchestrationDbPathForTests(path.join(scratch, "orchestration.db"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  setSystemAgentIds([]);
  ensureContextSourceStoreReady();
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  vi.unstubAllEnvs();
  fs.rmSync(scratch, { recursive: true, force: true });
});

async function repositoryLinked(access: "use" | "update", linkedToCaller = true) {
  const project = createProject({ name: "Arc work" });
  const other = createProject({ name: "Elsewhere" });
  const account = await saveStoredMemoryAccount({
    id: "fold-community:1",
    provider: "fold-community",
    name: "Our Fold",
    url: "https://fold.example.com",
    credentialRef: { source: "vault", provider: "player-one", id: "item-1" },
    place: "automatic",
    confirmed: true,
  });
  const memory = await connectMemory({
    account: account.id,
    space: REPO_PROJECT,
    projects: [linkedToCaller ? project.id : other.id],
    access,
  });
  return { project, memory };
}

/** `agentId: null` makes the call with no agent identity. */
async function save(projectId: string, params: Record<string, unknown>, agentId: string | null = "main") {
  const tool = createSaveMemoryTool(undefined, { agentId: agentId ?? undefined, projectId, sessionId: "s-1" });
  return tool.execute("call-1", params);
}

type Refusal = { status: string; error: string; message: string };

describe("save_memory and a repository space linked with manage", () => {
  it("lists it in the answer to {} with its repository, its branch and the repository-memory skill", async () => {
    const { project, memory } = await repositoryLinked("update");
    const answer = await save(project.id, {});
    expect(typeof answer).toBe("string");
    expect(answer).toContain(memory.ref);
    expect(answer).toContain("example-org/arc");
    expect(answer).toContain("`refs/heads/main`");
    expect(answer).toContain("`repository-memory`");
  });

  it("resolves its ref, and its source's older name, as target_slug to its save line", async () => {
    const { project, memory } = await repositoryLinked("update");
    for (const name of [memory.ref, memory.sourceId]) {
      const answer = await save(project.id, { target_slug: name });
      expect(typeof answer, name).toBe("string");
      expect(answer).toContain(`System: the example-org/arc repository's engram.`);
      expect(answer).toContain("`repository-memory`");
      expect(answer).toContain("`refs/heads/main`");
    }
  });
});

describe("save_memory and a repository space it may not write", () => {
  it("refuses one linked with use by its ref, saying saves need Use and update, never system_not_found", async () => {
    const { project, memory } = await repositoryLinked("use");
    const refusal = (await save(project.id, { target_slug: memory.ref })) as Refusal;
    expect(refusal.error).toBe("write_access_denied");
    expect(refusal.message).toContain(memory.ref);
    expect(refusal.message).toContain("Use and update");
    expect(refusal.message).toMatch(/linked to this project as Use/);
    expect(refusal.message).not.toContain("manual-fold:");
    // Nor is it offered by {}: nothing else is writable, so {} says so.
    const listed = (await save(project.id, {})) as Refusal;
    expect(listed.error).toBe("no_writable_systems");
  });

  it("answers one not linked to the caller's project as an unknown name", async () => {
    const { project, memory } = await repositoryLinked("update", false);
    const refusal = (await save(project.id, { target_slug: memory.ref })) as Refusal;
    expect(refusal.error).toBe("system_not_found");
    expect(refusal.message).not.toContain("manual-fold:");
    expect(refusal.message).not.toMatch(/linked/);
  });

  it("answers an agent in a sandbox as an unknown name, with a line that names no memory, even where the link is manage", async () => {
    const { project, memory } = await repositoryLinked("update");
    principal.local = false;
    const refusal = (await save(project.id, { target_slug: memory.ref })) as Refusal;
    expect(refusal.error).toBe("system_not_found");
    expect(refusal.message).toMatch(/An agent in a sandbox is offered no connected memory/);
    expect(refusal.message).not.toContain("Arc");
  });

  it("says a call with no agent identity has none, not that it is in a sandbox", async () => {
    const { project, memory } = await repositoryLinked("update");
    const refusal = (await save(project.id, { target_slug: memory.ref }, null)) as Refusal;
    expect(refusal.error).toBe("system_not_found");
    expect(refusal.message).toMatch(/no agent identity/);
    expect(refusal.message).not.toMatch(/sandbox/);
  });

  it("says the links could not be read when they cannot, never that the memory is not linked", async () => {
    const { project, memory } = await repositoryLinked("use");
    principal.policiesFail = true;
    const refusal = (await save(project.id, { target_slug: memory.ref })) as Refusal;
    expect(refusal.error).toBe("system_not_found");
    expect(refusal.message).toMatch(/memory links could not be read/);
    expect(refusal.message).not.toMatch(/not linked|as Use/);
  });

  it("names an unknown target as it was given, not as an old-style slug", async () => {
    const { project } = await repositoryLinked("use");
    const refusal = (await save(project.id, { target_slug: "no-such-space" })) as Refusal;
    expect(refusal.error).toBe("system_not_found");
    expect(refusal.message).toContain('"no-such-space"');
  });
});
