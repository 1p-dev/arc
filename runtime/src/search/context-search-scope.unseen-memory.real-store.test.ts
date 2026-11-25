/**
 * A memory's source id gives no access by itself (T-179ebcb758ad, Trust's
 * check on #223). Before #223, save_memory echoed a connected memory's source
 * id (`manual-fold:<uuid>`) to a caller in any project. Naming that id, or the
 * memory's ref, in `context_search` `sources` from a project the memory is not
 * linked to must search nothing: `sources` only narrow within the caller's
 * access. Through the real stores and the same resolver `context_search`
 * uses; only the network, the vault and the agent's sandbox check are stood
 * in for. (A jailed agent cannot call `context_search` at all: it is outside
 * `JAIL_FLOOR`, `agents/sandbox/jail-floor.ts`.)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const REPO_PROJECT = "5f0c2a9e-3b1d-4c7a-9e2f-8a6b4d1c0e7f";
const principal = vi.hoisted(() => ({ local: true }));

vi.mock("../knowledge/fold-source-credentials.js", () => ({
  linkFoldSourceCredential: async () => ({ grantCreated: true }),
  revokeFoldSourceCredentialGrant: async () => true,
  withFoldSourceCredential: async (_id: string, _ref: unknown, _project: unknown, use: (token: string) => unknown) =>
    use("test-token"),
  hasFoldSourceCredential: async () => true,
  listFoldSourceCredentialIds: async () => new Set<string>(),
  deleteFoldSourceCredential: async () => true,
  readFoldSourceCredentialItem: async () => null,
}));

vi.mock("../knowledge/fold-client.js", async (importOriginal) => {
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
    ...(await importOriginal<typeof import("../knowledge/fold-client.js")>()),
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

vi.mock("../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/policy/local-resource-principal.js")>()),
  agentHasLocalResourcePrincipal: () => principal.local,
}));

const { closeOrchestrationDb, setOrchestrationDbPathForTests } =
  await import("../player-one-db/orchestration-store.js");
const { closePlayerOneDb, setPlayerOneDbPathForTests } = await import("../player-one-db/database.js");
const { createProject, setSystemAgentIds } = await import("../projects/store.js");
const { ensureContextSourceStoreReady } = await import("../context-sources/service.js");
const { saveStoredMemoryAccount } = await import("../memory-providers/accounts/store.js");
const { connectMemory } = await import("../memory-providers/accounts/memories.js");
const { listSources } = await import("../context-sources/service.js");
const { buildProjectContextSearchScope, resolveContextSearchSources } = await import("./context-search-scope.js");

let scratch = "";

beforeEach(() => {
  principal.local = true;
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "unseen-memory-sources-"));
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

/** What `context_search` may search when a call in `projectId` names `sourceIds`. */
function named(projectId: string, sourceIds: string[]) {
  return resolveContextSearchSources("main", listSources(), buildProjectContextSearchScope(projectId, "main"), {
    kind: "explicit",
    sourceIds,
  });
}

describe("a memory's source id, named in sources", () => {
  it("searches nothing from a project the memory is not linked to, though it is linked with manage elsewhere", async () => {
    const { project, memory } = await repositoryLinked("update", false);
    const result = named(project.id, [memory.sourceId]);
    expect(result.allowedSourceIds).toEqual([]);
    expect(result.rejected.map((entry) => entry.sourceId)).toEqual([memory.sourceId]);
  });

  it("is searched where the memory is linked, so the refusal above is the link's", async () => {
    const { project, memory } = await repositoryLinked("use");
    expect(named(project.id, [memory.sourceId]).allowedSourceIds).toEqual([memory.sourceId]);
  });
});
