/**
 * `save_memory` and a repository space, through the tool and the real stores
 * (T-179ebcb758ad, the planner's live test of 2026-11-24, finding 3). Linked,
 * a repository space is listed by `{}` with its repository, its branch and
 * the `repository-memory` skill, and its ref (or an older name) as
 * `target_slug` gives its save line. A connected memory the caller can see
 * but the save rule (`save-rule.ts`) keeps out, such as one whose account
 * waits to be picked or a plain project from an account that takes no saves,
 * is refused as `write_access_denied` naming it by its ref and the rule's
 * reason, never `system_not_found` with an old-style `manual-fold:` slug
 * (still so on main at 9a453d7fe9). A caller offered no connected memory at
 * all (a sandbox, no agent identity, links that could not be read), and a
 * memory not linked to its project, get exactly the answer a made-up name of
 * the same shape gets, byte for byte (review of #223, Trust's bar).
 * Only the network, the vault, the agent's sandbox check and, in one test,
 * the links' read are stood in for.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const REPO_PROJECT = "5f0c2a9e-3b1d-4c7a-9e2f-8a6b4d1c0e7f";
const principal = vi.hoisted(() => ({ local: true, policiesFail: false, repository: true }));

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
  // With `principal.repository` false the project lists no repository: a plain Fold Community project.
  const listed = () =>
    principal.repository
      ? projects[0]
      : { ...projects[0], provider: "local", remote_owner: null, remote_repo: null, remote_branch: null };
  return {
    ...(await importOriginal<typeof import("../../knowledge/fold-client.js")>()),
    FoldClient: class {
      async getProject() {
        return listed();
      }
      async listProjects() {
        return { projects: [listed()], total: 1 };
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
const { listSources } = await import("../../context-sources/service.js");
const { foldSourceTag } = await import("../../search/sources/refs.js");

let scratch = "";

beforeEach(() => {
  principal.local = true;
  principal.policiesFail = false;
  principal.repository = true;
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

/** `place: "when-picked"` leaves the memory linked but waiting to be picked, so it is seen and takes no save. */
async function repositoryLinked(
  access: "use" | "update",
  linkedToCaller = true,
  place: "automatic" | "when-picked" = "automatic",
) {
  const project = createProject({ name: "Arc work" });
  const other = createProject({ name: "Elsewhere" });
  const account = await saveStoredMemoryAccount({
    id: "fold-community:1",
    provider: "fold-community",
    name: "Our Fold",
    url: "https://fold.example.com",
    credentialRef: { source: "vault", provider: "player-one", id: "item-1" },
    place,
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

/** The legacy `fold:<slug>` tag of the memory's source, as `target_slug` takes it. */
function tagOf(sourceId: string): string {
  const source = listSources().find((entry) => entry.id === sourceId);
  if (!source) {
    throw new Error(`no source ${sourceId}`);
  }
  return foldSourceTag(source);
}

/** A name of the same shape as `name` that names nothing here. */
function lookalike(name: string): string {
  const swapped = name.replace(/[0-9a-f]/g, (c) => (c === "0" ? "1" : "0"));
  return swapped === name ? `${name}x` : swapped;
}

describe("save_memory and a repository space it may save to", () => {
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

describe("save_memory and a connected memory it may not save to", () => {
  it("refuses one whose account waits to be picked by its ref and why, never system_not_found", async () => {
    const { project, memory } = await repositoryLinked("update", true, "when-picked");
    const refusal = (await save(project.id, { target_slug: memory.ref })) as Refusal;
    expect(refusal.error).toBe("write_access_denied");
    expect(refusal.message).toContain(memory.ref);
    expect(refusal.message).toMatch(/waits to be picked/);
    expect(refusal.message).not.toContain("manual-fold:");
    // Nor is it offered by {}: nothing else is writable, so {} says so.
    const listed = (await save(project.id, {})) as Refusal;
    expect(listed.error).toBe("no_writable_systems");
  });

  it("refuses a plain project from an account that takes no saves by its ref, linked as it may be", async () => {
    principal.repository = false;
    const { project, memory } = await repositoryLinked("use");
    const refusal = (await save(project.id, { target_slug: memory.ref })) as Refusal;
    expect(refusal.error).toBe("write_access_denied");
    expect(refusal.message).toContain(memory.ref);
    expect(refusal.message).toMatch(/takes no saves from agents/);
    expect(refusal.message).not.toMatch(/operator's to change/);
  });

  it("offers one linked as Use, since its writers save in the repository and never through the link", async () => {
    const { project, memory } = await repositoryLinked("use");
    const answer = await save(project.id, { target_slug: memory.ref });
    expect(typeof answer).toBe("string");
    expect(answer).toContain("`refs/heads/main`");
  });

  /** The answer to `name` and to a made-up name of its shape, each with its name taken out, as text. */
  async function bothAnswers(projectId: string, name: string, agentId?: string | null) {
    const fake = lookalike(name);
    expect(fake).not.toBe(name);
    const real = JSON.stringify(await save(projectId, { target_slug: name }, agentId));
    const none = JSON.stringify(await save(projectId, { target_slug: fake }, agentId));
    return { real: real.replaceAll(name, "<name>"), none: none.replaceAll(fake, "<name>") };
  }

  it("answers every name of one linked to another project exactly as a made-up name", async () => {
    const { project, memory } = await repositoryLinked("update", false);
    for (const name of [memory.ref, memory.sourceId, memory.id, tagOf(memory.sourceId)]) {
      const { real, none } = await bothAnswers(project.id, name);
      expect(real, name).toBe(none);
      expect(real, name).toContain("system_not_found");
      expect(real, name).not.toContain("Arc");
    }
  });

  it("answers an agent in a sandbox exactly as a made-up name, even where the link is manage", async () => {
    const { project, memory } = await repositoryLinked("update");
    principal.local = false;
    for (const name of [memory.ref, memory.sourceId, memory.id, tagOf(memory.sourceId)]) {
      const { real, none } = await bothAnswers(project.id, name);
      expect(real, name).toBe(none);
      expect(real, name).toContain("system_not_found");
    }
  });

  it("answers a call with no agent identity exactly as a made-up name, claiming no sandbox", async () => {
    const { project, memory } = await repositoryLinked("update");
    const { real, none } = await bothAnswers(project.id, memory.ref, null);
    expect(real).toBe(none);
    expect(real).not.toMatch(/sandbox/);
  });

  it("answers exactly as a made-up name when the links cannot be read, never claiming it is not linked", async () => {
    const { project, memory } = await repositoryLinked("update", true, "when-picked");
    principal.policiesFail = true;
    const { real, none } = await bothAnswers(project.id, memory.ref);
    expect(real).toBe(none);
    expect(real).not.toMatch(/not linked|as Use|waits to be picked/);
  });

  it("names an unknown target as it was given, not as an old-style slug", async () => {
    const { project } = await repositoryLinked("use");
    const refusal = (await save(project.id, { target_slug: "no-such-space" })) as Refusal;
    expect(refusal.error).toBe("system_not_found");
    expect(refusal.message).toContain('"no-such-space"');
  });
});
