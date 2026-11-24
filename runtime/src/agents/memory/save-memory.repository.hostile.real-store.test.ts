/**
 * Hostile tests for PR #223 (T-179ebcb758ad review): `save_memory`'s new
 * refusal for a connected memory, attacked for leaks and for new write paths.
 * Same stores and stand-ins as `save-memory.repository.real-store.test.ts`.
 *
 * 1. A sandboxed agent has no context_search, so before #223 every name it
 *    gave `target_slug` that was not one of its own spaces came back the same
 *    `system_not_found`. Its answer for a connected memory it cannot see must
 *    stay indistinguishable from its answer for a name that is nothing, and
 *    never carry the memory's ref or title.
 * 2. No name form (ref, case, padding, encoding, source id, registry id,
 *    legacy tag) gives a save line where the save rule (`save-rule.ts`)
 *    keeps the memory out or the caller is sandboxed.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const REPO_PROJECT = "5f0c2a9e-3b1d-4c7a-9e2f-8a6b4d1c0e7f";
const principal = vi.hoisted(() => ({ local: true }));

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
const { listSources } = await import("../../context-sources/service.js");
const { foldSourceTag } = await import("../../search/sources/refs.js");

let scratch = "";

beforeEach(() => {
  principal.local = true;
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

async function save(projectId: string, params: Record<string, unknown>) {
  const tool = createSaveMemoryTool(undefined, { agentId: "main", projectId, sessionId: "s-1" });
  return tool.execute("call-1", params);
}

type Refusal = { status: string; error: string; message: string };

/** The legacy `fold:<slug>` tag of the memory's source, as `sources` and `target_slug` take it. */
function tagOf(sourceId: string): string {
  const source = listSources().find((entry) => entry.id === sourceId);
  if (!source) {
    throw new Error(`no source ${sourceId}`);
  }
  return foldSourceTag(source);
}

/** A name of the same shape as `name` that names nothing here. */
function lookalike(name: string): string {
  return name.replace(/[0-9a-f]/g, (c) => (c === "0" ? "1" : "0"));
}

function asText(answer: unknown): string {
  return typeof answer === "string" ? answer : JSON.stringify(answer);
}

describe("hostile: a sandboxed agent learns nothing about a memory it cannot see", () => {
  it("answers a connected memory's ref, not linked to its project, exactly as a ref that names nothing", async () => {
    const { project, memory } = await repositoryLinked("update", false);
    principal.local = false;
    const fake = lookalike(memory.ref);
    const real = (await save(project.id, { target_slug: memory.ref })) as Refusal;
    const none = (await save(project.id, { target_slug: fake })) as Refusal;
    expect(real.error).toBe(none.error);
    expect(real.message.replaceAll(memory.ref, "<name>")).toBe(none.message.replaceAll(fake, "<name>"));
  });

  it("never names the memory's ref or title when asked by its source id, registry id or legacy tag", async () => {
    const { project, memory } = await repositoryLinked("update", false);
    principal.local = false;
    for (const name of [memory.sourceId, memory.id, tagOf(memory.sourceId)]) {
      const answer = asText(await save(project.id, { target_slug: name }));
      expect(answer, name).not.toContain(memory.ref);
      expect(answer, name).not.toContain("write_access_denied");
    }
  });

  it("gives a legacy tag that names a memory the same answer as a tag that names nothing", async () => {
    const { project, memory } = await repositoryLinked("use", false);
    principal.local = false;
    const tag = tagOf(memory.sourceId);
    const real = (await save(project.id, { target_slug: tag })) as Refusal;
    const none = (await save(project.id, { target_slug: "fold:no-such-repository" })) as Refusal;
    expect(real.error).toBe(none.error);
  });
});

describe("hostile: no name form gives a save line it should not", () => {
  const SAVE_LINE = "System: the example-org/arc repository's engram.";

  function namesOf(memory: { ref: string; sourceId: string; id: string }): string[] {
    return [
      memory.ref,
      memory.ref.toUpperCase(),
      ` ${memory.ref} `,
      `${memory.ref}/`,
      encodeURIComponent(memory.ref),
      memory.ref.replace("fold-community://", "FOLD-COMMUNITY://"),
      memory.sourceId,
      memory.sourceId.toUpperCase(),
      memory.id,
      tagOf(memory.sourceId),
      tagOf(memory.sourceId).toUpperCase(),
    ];
  }

  it("waiting to be picked: every name is refused, never a guide", async () => {
    const { project, memory } = await repositoryLinked("update", true, "when-picked");
    for (const name of namesOf(memory)) {
      const answer = await save(project.id, { target_slug: name });
      expect(typeof answer, name).not.toBe("string");
      expect(asText(answer), name).not.toContain(SAVE_LINE);
      expect(asText(answer), name).not.toContain("refs/heads/main");
    }
  });

  it("linked with manage but asked from a sandbox: every name is refused, never a guide", async () => {
    const { project, memory } = await repositoryLinked("update");
    principal.local = false;
    for (const name of namesOf(memory)) {
      const answer = await save(project.id, { target_slug: name });
      expect(typeof answer, name).not.toBe("string");
      expect(asText(answer), name).not.toContain(SAVE_LINE);
    }
    // Nor does {} offer it.
    expect(asText(await save(project.id, {}))).not.toContain(memory.ref);
  });

  it("linked with manage to another project: every name is refused, and the not-found list never names it", async () => {
    const { project, memory } = await repositoryLinked("update", false);
    for (const name of namesOf(memory)) {
      const answer = await save(project.id, { target_slug: name });
      expect(typeof answer, name).not.toBe("string");
      expect(asText(answer), name).not.toContain(SAVE_LINE);
    }
    const unknown = asText(await save(project.id, { target_slug: "no-such-space" }));
    expect(unknown).not.toContain(memory.ref);
  });
});

describe("hostile, round 2: what cannot be seen reads byte for byte as nothing", () => {
  it("outside a sandbox, an unlinked memory's ref reads exactly as a ref that names nothing", async () => {
    const { project, memory } = await repositoryLinked("update", false);
    const fake = lookalike(memory.ref);
    const real = (await save(project.id, { target_slug: memory.ref })) as Refusal;
    const none = (await save(project.id, { target_slug: fake })) as Refusal;
    expect(real.error).toBe("system_not_found");
    expect(real.error).toBe(none.error);
    expect(real.message.replaceAll(memory.ref, "<name>")).toBe(none.message.replaceAll(fake, "<name>"));
  });

  it("outside a sandbox, an unlinked memory's source id, registry id and tag never name it", async () => {
    const { project, memory } = await repositoryLinked("use", false);
    for (const name of [memory.sourceId, memory.id, tagOf(memory.sourceId)]) {
      const answer = (await save(project.id, { target_slug: name })) as Refusal;
      expect(answer.error, name).toBe("system_not_found");
      expect(answer.message, name).not.toContain(memory.ref);
      expect(answer.message, name).not.toContain("Elsewhere");
    }
  });

  it("from a sandbox, a memory linked to its own project reads exactly as a ref that names nothing", async () => {
    const { project, memory } = await repositoryLinked("use");
    principal.local = false;
    const fake = lookalike(memory.ref);
    const real = (await save(project.id, { target_slug: memory.ref })) as Refusal;
    const none = (await save(project.id, { target_slug: fake })) as Refusal;
    expect(real.error).toBe(none.error);
    expect(real.message.replaceAll(memory.ref, "<name>")).toBe(none.message.replaceAll(fake, "<name>"));
  });

  it("a memory the caller can see but may not save to still gets the clear refusal naming it", async () => {
    const { project, memory } = await repositoryLinked("update", true, "when-picked");
    for (const name of [memory.ref, memory.sourceId, memory.id, tagOf(memory.sourceId)]) {
      const answer = (await save(project.id, { target_slug: name })) as Refusal;
      expect(answer.error, name).toBe("write_access_denied");
      expect(answer.message, name).toContain(memory.ref);
    }
  });
});
