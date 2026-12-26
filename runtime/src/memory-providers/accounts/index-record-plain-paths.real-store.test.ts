/**
 * What a connected memory's index record is to every way in that is not its
 * memory provider's (`index-record-write.ts`, Frank, 2026-11-20): a key
 * captured in one project's chat still opens no plain Fold source for
 * another project; no input an agent can give, to `fold_sources`, its page
 * methods, `context_connections` or `memory_accounts`, reaches the record or
 * names its key; and the page's edits and deletes refuse the record from the
 * moment its row exists. Through the real stores and a real vault
 * (`index-record.test-harness.ts`); only the Fold server is stood in for.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { VaultRef } from "../../vault/types.js";
import {
  accountUser,
  capturedKey,
  opensWith,
  sourceUser,
  usersOfKey,
  useRealStoresAndVault,
} from "./index-record.test-harness.js";

const fold = vi.hoisted(() => ({
  /** What the account's key lists on the server. */
  listed: [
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
  ],
  /** A project on the server the account's listing does not name. */
  unlisted: { id: "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a", slug: "other", name: "Other", description: "" },
  searched: [] as Array<{ key: string; project: string }>,
}));

/** Runs once each time a manual Fold source's row is written: the moment a memory's index record exists. */
const written = vi.hoisted(() => ({ onRow: null as ((id: string) => void) | null }));

vi.mock("../../knowledge/fold-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../knowledge/fold-client.js")>()),
  FoldClient: class {
    readonly key: string;
    constructor(_url: string, key: string) {
      this.key = key;
    }
    async getProject(ref: string) {
      const project = [...fold.listed, fold.unlisted].find((entry) => entry.id === ref.toLowerCase());
      if (!project) {
        throw new Error("Fold answered 404");
      }
      return project;
    }
    async listProjects() {
      return { projects: fold.listed, total: fold.listed.length };
    }
    async search(project: string) {
      fold.searched.push({ key: this.key, project });
      return { results: [] };
    }
  },
}));

vi.mock("../../context-sources/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../context-sources/store.js")>();
  return {
    ...actual,
    // The memory provider's own writer, and the Fold Sources service's, which made the record before it.
    writeMemoryIndexRecord: (input: Parameters<typeof actual.writeMemoryIndexRecord>[0]) => {
      const result = actual.writeMemoryIndexRecord(input);
      if ("written" in result) {
        written.onRow?.(result.written.id);
      }
      return result;
    },
    createOrPromoteManualFoldSource: (...args: Parameters<typeof actual.createOrPromoteManualFoldSource>) => {
      const source = actual.createOrPromoteManualFoldSource(...args);
      written.onRow?.(source.id);
      return source;
    },
  };
});

const { getFoldSource, listFoldSourceProjectLinks } = await import("../../context-sources/store.js");
const { getSource, listSources } = await import("../../context-sources/service.js");
const { createContextConnectionsTool } = await import("../../context-connections/tool.js");
const { foldSourcesHandlers } = await import("../../gateway/server-methods/fold-sources.js");
const { memoryAccountsHandlers } = await import("../../gateway/server-methods/memory-accounts.js");
const { getFoldSourcesService } = await import("../../knowledge/fold-sources/default-service.js");
const { createFoldSourcesTool } = await import("../../knowledge/fold-sources/tool.js");
const { createProject } = await import("../../projects/store.js");
const { providerFor } = await import("../registry.js");
const { connectMemory } = await import("./memories.js");
const { addMemoryAccount } = await import("./service.js");

const SERVER = "https://fold.example.com";
const REPO_PROJECT = "5f0c2a9e-3b1d-4c7a-9e2f-8a6b4d1c0e7f";
const OTHER_PROJECT = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a";
/** The names the call context once took to let a memory account's own call past a plain source's checks. */
const SMUGGLED = (accountId: string, sourceId: string) => ({
  connectingMemoryOf: accountId,
  memoryIndexRecord: sourceId,
  connecting_memory_of: accountId,
  memory_index_record: sourceId,
});

useRealStoresAndVault("index-record-plain-paths-");

beforeEach(() => {
  written.onRow = null;
  fold.searched = [];
});

type Handlers = typeof foldSourcesHandlers;
type Reply = [boolean, Record<string, unknown>?];
/** The UI's own client, and an agent's tools over the loopback, as the gateway tells them apart. */
const PAGE = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write"],
    client: { id: "player-one-control-ui", version: "1", platform: "test", mode: "ui" },
  },
};
const AGENT_TOOL = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write"],
    client: { id: "gateway-client", version: "1", platform: "test", mode: "backend" },
  },
};

async function call(handlers: Handlers, method: string, params: Record<string, unknown>, client = PAGE) {
  const respond = vi.fn();
  await handlers[method]?.({
    params,
    respond: respond as never,
    context: {} as never,
    client: client as never,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  } as never);
  // The answer and its payload; the refusal log's wrapper passes on two more, unset here.
  return (respond.mock.calls[0] ?? []).slice(0, 2) as Reply;
}

type ToolLike = { execute(id: string, raw: Record<string, unknown>): Promise<{ content: Array<{ text: string }> }> };

/** One call of an agent's tool from a chat in the project, and its answer. */
async function fromChat(tool: ToolLike, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await tool.execute("call-1", params);
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}

const SESSION = "agent:main:work-chat";
const foldSourcesFrom = (projectId: string) => createFoldSourcesTool("main", SESSION, undefined, () => projectId);
const contextConnectionsFrom = (projectId: string) =>
  createContextConnectionsTool("main", SESSION, undefined, () => projectId);

/** An account whose key was captured in the chat project, and a repository space connected from it to the work project. */
async function connectedFromAChat() {
  const chat = createProject({ name: "Launch chat" });
  const work = createProject({ name: "Arc work" });
  const key = await capturedKey("key-typed-in-the-chat", chat.id);
  const { account } = await addMemoryAccount({ provider: "fold-community", url: SERVER, credentialRef: key });
  const memory = await connectMemory({ account: account.id, space: REPO_PROJECT, projects: [work.id] });
  return { chat, work, key, account, memory };
}

function rowsOn(project: string) {
  return listSources().filter((source) => source.foldProjectId === project);
}

/** The key search sends the server for the source, through its provider. */
async function searchedWith(sourceId: string): Promise<string | undefined> {
  const source = getSource(sourceId);
  if (!source) {
    throw new Error(`no source ${sourceId}`);
  }
  const opened = await providerFor(source).open(source);
  if (!("backend" in opened)) {
    throw new Error(opened.unavailable);
  }
  fold.searched = [];
  await opened.backend.search({ query: "launch", limit: 5 });
  return fold.searched[0]?.key;
}

describe("a key captured in one project's chat, for a plain Fold source in another project", () => {
  it("is still refused credential_project_access_denied, from a chat and from the page, and its own project takes it", async () => {
    const { chat, work, key } = await connectedFromAChat();
    const users = await usersOfKey(key);
    const source = { endpointUrl: SERVER, foldProjectId: OTHER_PROJECT, credentialRef: key };

    // The key already goes to that server, so only the project it belongs to refuses it.
    const chatAnswer = await fromChat(foldSourcesFrom(work.id), {
      action: "create",
      display_name: "Other notes",
      endpoint_url: SERVER,
      fold_project_id: OTHER_PROJECT,
      credential_ref: key,
    });
    expect(chatAnswer).toMatchObject({ ok: false, error: "credential_project_access_denied" });
    expect(
      await call(foldSourcesHandlers, "fold_sources.create", {
        project: work.id,
        displayName: "Other notes",
        linkToProject: true,
        ...source,
      }),
    ).toEqual([false, expect.objectContaining({ error: "credential_project_access_denied" })]);
    expect(rowsOn(OTHER_PROJECT)).toEqual([]);
    expect(await usersOfKey(key)).toEqual(users);

    const own = await call(foldSourcesHandlers, "fold_sources.create", {
      project: chat.id,
      displayName: "Other notes",
      linkToProject: true,
      ...source,
    });
    expect(own[0]).toBe(true);
    expect(rowsOn(OTHER_PROJECT)).toHaveLength(1);
  });
});

describe("no input an agent gives reaches a memory's index record", () => {
  it("refuses fold_sources from a project's chat for the memory's space and record, whatever the call names", async () => {
    const { work, key, account, memory } = await connectedFromAChat();
    const record = getFoldSource(memory.sourceId);
    const users = await usersOfKey(key);
    const tool = foldSourcesFrom(work.id);
    const smuggled = SMUGGLED(account.id, memory.sourceId);

    expect(
      await fromChat(tool, {
        action: "create",
        display_name: "Arc code",
        endpoint_url: SERVER,
        fold_project_id: REPO_PROJECT,
        credential_ref: key,
        ...smuggled,
      }),
    ).toMatchObject({ ok: false, error: "source_is_connected_memory" });
    expect(
      await fromChat(tool, {
        action: "update",
        id: memory.sourceId,
        display_name: "Mine now",
        credential_ref: key,
        ...smuggled,
      }),
    ).toMatchObject({ ok: false, error: "source_is_account_memory" });
    expect(
      await fromChat(tool, { action: "delete", id: memory.sourceId, confirm: memory.sourceId, ...smuggled }),
    ).toMatchObject({ ok: false, error: "source_is_account_memory" });

    expect(getFoldSource(memory.sourceId)).toEqual(record);
    expect(rowsOn(REPO_PROJECT).map((source) => source.id)).toEqual([memory.sourceId]);
    expect(await usersOfKey(key)).toEqual(users);
  });

  it("refuses the page's fold_sources methods the same, with the memory's account and record in their params", async () => {
    const { work, key, account, memory } = await connectedFromAChat();
    const record = getFoldSource(memory.sourceId);
    const other: VaultRef = await capturedKey("someone-elses-key", work.id);
    const smuggled = SMUGGLED(account.id, memory.sourceId);

    expect(
      await call(foldSourcesHandlers, "fold_sources.create", {
        project: work.id,
        displayName: "Arc code",
        endpointUrl: SERVER,
        foldProjectId: REPO_PROJECT,
        credentialRef: key,
        linkToProject: true,
        ...smuggled,
      }),
    ).toEqual([false, expect.objectContaining({ error: "source_is_connected_memory" })]);
    expect(
      await call(foldSourcesHandlers, "fold_sources.update", {
        project: work.id,
        id: memory.sourceId,
        credentialRef: other,
        ...smuggled,
      }),
    ).toEqual([false, expect.objectContaining({ error: "resource_source_derived" })]);

    expect(getFoldSource(memory.sourceId)).toEqual(record);
    expect(await usersOfKey(other)).toEqual([]);
  });

  it("refuses context_connections a project's source edge to the record", async () => {
    const { work, memory } = await connectedFromAChat();

    const answer = await fromChat(contextConnectionsFrom(work.id), {
      action: "bulk_update",
      source_ids: [memory.sourceId],
      membership_action: "ensure",
    });

    expect(answer).toMatchObject({ ok: false });
    expect(JSON.stringify(answer)).toContain("resource_source_derived");
    expect(listFoldSourceProjectLinks(memory.sourceId)).toEqual([]);
  });

  it("connects through memory_accounts with the account's own key, never one the call names", async () => {
    const chat = createProject({ name: "Launch chat" });
    const work = createProject({ name: "Arc work" });
    const key = await capturedKey("key-typed-in-the-chat", chat.id);
    const other = await capturedKey("someone-elses-key", work.id);
    const { account } = await addMemoryAccount({ provider: "fold-community", url: SERVER, credentialRef: key });

    const [ok, answer] = await call(
      memoryAccountsHandlers,
      "memory_accounts.connect",
      {
        account: account.id,
        space: REPO_PROJECT,
        projects: [work.id],
        credentialRef: other,
        credential_ref: other,
        ...SMUGGLED(account.id, "manual-fold:chosen-by-the-call"),
      },
      AGENT_TOOL,
    );

    expect(ok).toBe(true);
    const memory = answer?.memory as { sourceId: string };
    expect(memory.sourceId).not.toBe("manual-fold:chosen-by-the-call");
    expect(getSource(memory.sourceId)?.config).toMatchObject({ credentialRef: key });
    expect(await usersOfKey(other)).toEqual([]);
    expect(await usersOfKey(key)).toEqual([accountUser(account.id), sourceUser(memory.sourceId)].toSorted());
    expect(await searchedWith(memory.sourceId)).toBe("key-typed-in-the-chat");
  });
});

// The key below belongs to no project, so the route before this one reached
// the same steps and the moment the record is marked is the only difference.
describe("a memory's index record refuses the page's edits and deletes from the moment its row exists", () => {
  it("refuses them right after a connect, and the record stays as it was", async () => {
    const work = createProject({ name: "Arc work" });
    const key = await capturedKey("the-key");
    const { account } = await addMemoryAccount({ provider: "fold-community", url: SERVER, credentialRef: key });
    const memory = await connectMemory({ account: account.id, space: REPO_PROJECT, projects: [work.id] });
    const record = getFoldSource(memory.sourceId);

    expect(
      await call(foldSourcesHandlers, "fold_sources.update", {
        project: work.id,
        id: memory.sourceId,
        displayName: "Mine now",
      }),
    ).toEqual([false, expect.objectContaining({ error: "resource_source_derived" })]);
    expect(
      await call(foldSourcesHandlers, "fold_sources.delete", {
        project: work.id,
        id: memory.sourceId,
        confirm: memory.sourceId,
      }),
    ).toEqual([false, expect.objectContaining({ error: "resource_source_derived" })]);
    expect(getFoldSource(memory.sourceId)).toEqual(record);
    expect(await opensWith(memory.sourceId, key)).toBe("the-key");
  });

  it("refuses an edit and a delete started the moment the row is written, before the connect returns", async () => {
    const work = createProject({ name: "Arc work" });
    const key = await capturedKey("the-key");
    const { account } = await addMemoryAccount({ provider: "fold-community", url: SERVER, credentialRef: key });
    const service = await getFoldSourcesService();
    const outcome = (attempt: Promise<unknown>) =>
      attempt.then(
        () => "went through",
        (error: { code?: string }) => error.code ?? "no code",
      );
    const attempts: Array<Promise<string>> = [];
    written.onRow = (id) => {
      written.onRow = null;
      attempts.push(outcome(service.update({ project: work.id, id, displayName: "Mine now" }, { actor: "ui" })));
      attempts.push(outcome(service.delete({ project: work.id, id, confirm: id }, { actor: "ui" })));
    };

    const memory = await connectMemory({ account: account.id, space: REPO_PROJECT, title: "Arc", projects: [work.id] });

    expect(await Promise.all(attempts)).toEqual(["resource_source_derived", "resource_source_derived"]);
    expect(getFoldSource(memory.sourceId)).toMatchObject({ name: "Arc", isManual: true });
    expect(await opensWith(memory.sourceId, key)).toBe("the-key");
  });
});
