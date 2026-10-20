/**
 * Where a received set lands, who may write it there, and who can open it.
 *
 * THE CLAIM UNDER TEST IS A SENTENCE IN A CHAT: "N files arrived in folder X".
 * It is true only if whoever the files are FOR can open X, so every arm of the
 * rule proves its WRITER and its READER, each through the door that party really
 * uses, with an inversion beside it. The reader is the test of the rule.
 *
 * REAL, EVERYWHERE: the project store and its provisioning
 * (`createProvisionedProject`, as production makes a project), production's own
 * chat creation (`ensureA2aLocalChat`, `ensureA2aImportedChat`), the workspace
 * manager's registration of an agent's workspace, the default agent resolver,
 * `requireWorkspaceFileAccess` for every agent, and for a PERSON the gateway's
 * own `workspace.files.list` handler, because a person's workspace UI never
 * passes through the agent access layer. NOTHING IS A DOUBLE.
 *
 * WHY THIS FILE EXISTS AT ALL. `{03f}` left the authority of rule 1 unverified,
 * and nothing on main could have shown it: every earlier transfer fixture makes
 * its actor the workspace's canonical OWNER, which answers before a project
 * link is read, and `workspaces/tools.project-default.test.ts` doubles both the
 * resolver and the access check.
 *
 * EVERY REFUSAL PINS ITS REASON. A bare `toThrow()` also passes on an unknown
 * workspace, which is a fixture mistake and not an authority.
 *
 * Chats are made per case under a new key: the shared setup clears the session
 * store after every test and the chat catalogue persists (`{03f}`'s traps).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isAgentJailed } from "../../agents/policy/local-resource-principal.js";
import { chatUploadFolderName } from "../../agents/sandbox/chat-uploads.js";
import { resolvePlayerOneWorkspacesDir } from "../../canon/paths.js";
import { workspaceHandlers } from "../../gateway/server-methods/workspace.js";
import { createProvisionedProject } from "../../projects/setup.js";
import { requireWorkspaceFileAccess, type WorkspaceCallerContext } from "../../workspaces/access.js";
import { workspaceCreate } from "../../workspaces/manager.js";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a.test-helpers.js";
import { ensureA2aImportedChat, ensureA2aLocalChat } from "../conversation/local-chat.js";
import { loadA2aInstanceIdentity } from "../identity.js";
import {
  A2A_TRANSFER_INBOX_FOLDER,
  a2aTransferSetTag,
  resolveA2aTransferDestination,
  type A2aTransferDestination,
} from "./transfer-destination.js";

const DEFAULT_AGENT = "main";
const HOST_AGENT = "transfer-destination-host";
const JAILED_AGENT = "transfer-destination-jailed";
const IMPORTED_AGENT = "transfer-destination-imported";
const UNHOUSED_AGENT = "transfer-destination-unhoused";
const SET_ID = "a".repeat(64);

let env: A2aTestEnvironment;
let caseNumber = 0;
const workspaceOf = new Map<string, { id: string; localPath: string }>();

async function chatOf(agentId: string, projectId?: string): Promise<string> {
  caseNumber += 1;
  const sessionKey = `agent:${agentId}:a2a:destination-${caseNumber}`;
  const create = agentId === IMPORTED_AGENT ? ensureA2aImportedChat : ensureA2aLocalChat;
  await create({ sessionKey, agentId, ...(projectId ? { projectId } : {}) });
  return sessionKey;
}

function resolved(sessionKey: string): A2aTransferDestination {
  const destination = resolveA2aTransferDestination({ sessionKey, setId: SET_ID });
  if (!destination) {
    throw new Error("the rule found no destination");
  }
  return destination;
}

/** One file of the set, as the workspace-relative path a writer or a reader names. */
const fileIn = (destination: A2aTransferDestination): string => `${destination.folder}/notes/readme.txt`;

const ask = (destination: A2aTransferDestination, context: WorkspaceCallerContext, need: "use" | "manage") =>
  requireWorkspaceFileAccess(destination.workspaceId, undefined, fileIn(destination), context, need);

describe("where a received set lands", () => {
  beforeAll(async () => {
    env = createA2aTestEnvironment("a2a-transfer-destination-");
    // The identity a gateway makes at first boot: it keys a jailed chat's folder name.
    expect(loadA2aInstanceIdentity().ok).toBe(true);
    env.writeAgentsConfig([
      { id: DEFAULT_AGENT, default: true },
      { id: HOST_AGENT },
      { id: JAILED_AGENT, sandbox: { mode: "all" } },
      { id: IMPORTED_AGENT, runtime: { type: "a2a" } },
      { id: UNHOUSED_AGENT },
    ]);
    // Projects and workspaces are PROVISIONED below, which creates directories.
    // Refuse to run at all unless they fall inside the throwaway home the shared
    // setup installs: this must never write into a person's real workspaces.
    // Compared as spelled AND as the temp root really is, without asking for the
    // workspaces directory itself, which a fresh throwaway home does not have.
    const workspaces = path.resolve(resolvePlayerOneWorkspacesDir());
    const tempRoots = [path.resolve(os.tmpdir()), fs.realpathSync.native(os.tmpdir())];
    if (!tempRoots.some((temp) => workspaces.startsWith(`${temp}${path.sep}`))) {
      throw new Error("the workspaces root is not under the temp directory; refusing to provision anything here");
    }
    // An agent's own workspace, registered the way `ensureAgentWorkspaces` does.
    // `UNHOUSED_AGENT` deliberately gets none.
    for (const agentId of [DEFAULT_AGENT, HOST_AGENT, JAILED_AGENT]) {
      const workspace = await workspaceCreate({
        name: `${agentId} workspace`,
        localPath: path.join(env.directory, "workspaces", agentId),
        agentId,
        projectLinkMode: "owner-managed",
      });
      workspaceOf.set(agentId, { id: workspace.id, localPath: workspace.localPath });
    }
  });

  afterAll(() => {
    env.dispose();
  });

  it("names the folder itself, from the set id and nothing a peer chose", () => {
    expect(a2aTransferSetTag(SET_ID)).toMatch(/^[0-9a-f]{8}$/);
    expect(a2aTransferSetTag(SET_ID)).not.toBe(SET_ID.slice(0, 8));
    expect(a2aTransferSetTag("b".repeat(64))).not.toBe(a2aTransferSetTag(SET_ID));
  });

  describe("a chat filed in a project", () => {
    it("lands in the project's default workspace, written by the default agent", async () => {
      const { project, defaultWorkspace } = await createProvisionedProject({ name: "Destination project one" });
      const destination = resolved(await chatOf(HOST_AGENT, project.id));
      expect(destination).toMatchObject({
        rule: "project",
        workspaceId: defaultWorkspace.id,
        actorAgentId: DEFAULT_AGENT,
        folder: `${A2A_TRANSFER_INBOX_FOLDER}/${a2aTransferSetTag(SET_ID)}`,
      });
    });

    it("lets the writer in through the chat's own project link, as a non-owner", async () => {
      const { project } = await createProvisionedProject({ name: "Destination project two" });
      const destination = resolved(await chatOf(HOST_AGENT, project.id));
      const access = await ask(
        destination,
        { agentId: destination.actorAgentId, sessionKey: destination.sessionKey },
        "manage",
      );
      expect(access.access).toMatchObject({ manage: true, scope: "project" });
    });

    it("lets the chat's own agent open the folder", async () => {
      const { project } = await createProvisionedProject({ name: "Destination project three" });
      const destination = resolved(await chatOf(HOST_AGENT, project.id));
      const access = await ask(destination, { agentId: HOST_AGENT, sessionKey: destination.sessionKey }, "use");
      expect(access.access.use).toBe(true);
    });

    // INVERSION: the authority is the chat's project and nothing the default
    // agent holds in its own right.
    it("refuses the writer when no chat scopes it to the project", async () => {
      const { project } = await createProvisionedProject({ name: "Destination project four" });
      const destination = resolved(await chatOf(HOST_AGENT, project.id));
      await expect(ask(destination, { agentId: destination.actorAgentId }, "manage")).rejects.toThrow(
        /^workspace_in_another_project:.*no project context/,
      );
    });

    // INVERSION: a chat in another project is no authority, for writer or reader.
    it("refuses both the writer and a reader that come from a chat in another project", async () => {
      const mine = await createProvisionedProject({ name: "Destination project five" });
      const other = await createProvisionedProject({ name: "Destination project six" });
      const destination = resolved(await chatOf(HOST_AGENT, mine.project.id));
      const elsewhere = await chatOf(HOST_AGENT, other.project.id);
      await expect(
        ask(destination, { agentId: destination.actorAgentId, sessionKey: elsewhere }, "manage"),
      ).rejects.toThrow(/^workspace_in_another_project:/);
      await expect(ask(destination, { agentId: HOST_AGENT, sessionKey: elsewhere }, "use")).rejects.toThrow(
        /^workspace_in_another_project:/,
      );
    });
  });

  describe("a chat in no project, belonging to a local agent", () => {
    it("lands in that agent's own workspace, written under its own authority", async () => {
      const destination = resolved(await chatOf(HOST_AGENT));
      expect(destination).toMatchObject({
        rule: "chat_agent",
        workspaceId: workspaceOf.get(HOST_AGENT)?.id,
        actorAgentId: HOST_AGENT,
      });
      const context = { agentId: HOST_AGENT, sessionKey: destination.sessionKey };
      expect((await ask(destination, context, "manage")).access).toMatchObject({ manage: true, scope: "owner" });
      expect((await ask(destination, context, "use")).access.use).toBe(true);
    });

    // INVERSION, AND THE REASON THE RULE HAS THIS ARM: an agent's workspace is
    // private to it, so the default agent can neither write a host's files
    // there nor could the host read them out of the default agent's.
    it("keeps the default agent out of it, and the chat's agent out of the default agent's", async () => {
      const destination = resolved(await chatOf(HOST_AGENT));
      await expect(
        ask(destination, { agentId: DEFAULT_AGENT, sessionKey: destination.sessionKey }, "manage"),
      ).rejects.toThrow(/^workspace_owned_by_another_agent:/);
      const defaultAgents = { ...destination, workspaceId: workspaceOf.get(DEFAULT_AGENT)?.id ?? "" };
      await expect(
        ask(defaultAgents, { agentId: HOST_AGENT, sessionKey: destination.sessionKey }, "use"),
      ).rejects.toThrow(/^workspace_owned_by_another_agent:/);
    });

    // A JAILED AGENT'S CHATS SHARE ONE JAIL: a set kept in the shared inbox
    // was readable from every other chat the agent has (A4 review).
    it("keeps a jailed agent's set in its own chat's folder, apart from the agent's other chats", async () => {
      const first = resolved(await chatOf(JAILED_AGENT));
      const second = resolved(await chatOf(JAILED_AGENT));
      const folderOf = (destination: A2aTransferDestination) => chatUploadFolderName(destination.sessionKey);

      expect(folderOf(first)).toMatch(/^[0-9a-f]{32}$/);
      expect(first.folder).toBe(`${A2A_TRANSFER_INBOX_FOLDER}/${folderOf(first)}/${a2aTransferSetTag(SET_ID)}`);
      expect(second.folder).toBe(`${A2A_TRANSFER_INBOX_FOLDER}/${folderOf(second)}/${a2aTransferSetTag(SET_ID)}`);
      expect(second.folder).not.toBe(first.folder);
    });

    it("lands a jailed agent's set in its own workspace even when the chat is filed in a project", async () => {
      const { project } = await createProvisionedProject({ name: "Destination project for a jailed chat" });
      const destination = resolved(await chatOf(JAILED_AGENT, project.id));
      expect(destination).toMatchObject({
        rule: "chat_agent",
        workspaceId: workspaceOf.get(JAILED_AGENT)?.id,
        actorAgentId: JAILED_AGENT,
      });
    });

    // THE ACCESS LAYER'S HALF OF "a jailed agent can open its own inbox". What
    // the jail's own filesystem view shows is not something this file can see.
    it("lets a jailed agent through the access layer to its own workspace's inbox", async () => {
      // POSITIVE CONTROL: read as jailed, or this case is the plain one again.
      expect(isAgentJailed(JAILED_AGENT)).toBe(true);
      expect(isAgentJailed(HOST_AGENT)).toBe(false);
      const destination = resolved(await chatOf(JAILED_AGENT));
      expect(destination).toMatchObject({ rule: "chat_agent", actorAgentId: JAILED_AGENT });
      const context = { agentId: JAILED_AGENT, sessionKey: destination.sessionKey, sandboxed: true };
      expect((await ask(destination, context, "manage")).access.manage).toBe(true);
      expect((await ask(destination, context, "use")).access.use).toBe(true);
    });
  });

  describe("a person's direct chat with an imported agent", () => {
    it("lands in the default agent's own workspace, written under its own authority", async () => {
      const destination = resolved(await chatOf(IMPORTED_AGENT));
      expect(destination).toMatchObject({
        rule: "default_agent",
        workspaceId: workspaceOf.get(DEFAULT_AGENT)?.id,
        actorAgentId: DEFAULT_AGENT,
      });
      const access = await ask(destination, { agentId: DEFAULT_AGENT, sessionKey: destination.sessionKey }, "manage");
      expect(access.access).toMatchObject({ manage: true, scope: "owner" });
    });

    // THE READER IS A PERSON, so the door is the gateway's own file listing and
    // not the agent access layer, which a person's workspace UI never touches.
    it("lets the person open the folder through the workspace UI's own listing", async () => {
      const destination = resolved(await chatOf(IMPORTED_AGENT));
      const root = workspaceOf.get(DEFAULT_AGENT)?.localPath ?? "";
      fs.mkdirSync(path.join(root, destination.folder, "notes"), { recursive: true });
      fs.writeFileSync(path.join(root, fileIn(destination)), "hello");
      const answers: Array<{ ok: boolean; payload: unknown }> = [];
      const list = workspaceHandlers["workspace.files.list"] as unknown as (options: {
        params: Record<string, unknown>;
        respond: (ok: boolean, payload: unknown) => void;
      }) => Promise<void>;
      await list({
        params: { workspaceId: destination.workspaceId, path: `${destination.folder}/notes` },
        respond: (ok, payload) => answers.push({ ok, payload }),
      });
      expect(answers).toHaveLength(1);
      expect(answers[0]?.ok).toBe(true);
      expect(JSON.stringify(answers[0]?.payload)).toContain("readme.txt");
    });

    // INVERSION: the chat's own agent runs on another instance and holds
    // nothing here, so it can never be the actor the rule picks.
    it("never writes as the imported agent, which holds nothing on this instance", async () => {
      const destination = resolved(await chatOf(IMPORTED_AGENT));
      expect(destination.actorAgentId).not.toBe(IMPORTED_AGENT);
      await expect(
        ask(destination, { agentId: IMPORTED_AGENT, sessionKey: destination.sessionKey }, "manage"),
      ).rejects.toThrow(/imported_agent_no_local_resources/);
    });
  });

  it("finds no destination for a chat whose agent has no registered workspace", async () => {
    expect(resolveA2aTransferDestination({ sessionKey: await chatOf(UNHOUSED_AGENT), setId: SET_ID })).toBeNull();
  });

  it("finds no destination without a chat", () => {
    expect(resolveA2aTransferDestination({ sessionKey: "  ", setId: SET_ID })).toBeNull();
  });
});
