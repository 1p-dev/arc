import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../acp/control-plane/manager.js", () => ({
  getAcpSessionManager: () => ({
    liveSessionKeys: () => [],
    endSessionWork: () => undefined,
  }),
}));

vi.mock("../seat-keys/end.js", () => ({
  endSeatKeysOfSession: async () => 0,
  endSeatKeysOfAgent: async () => 0,
}));

vi.mock("../run-notice/cancel.js", () => ({
  cancelSessionRunNotices: () => 0,
}));

vi.mock("../gateway/session-utils.js", () => ({
  loadSessionEntry: () => ({ entry: undefined }),
}));

import { endWorkOfRemovedAgent } from "../gateway/chat-work-end.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { clearProjectEntityPresenceChecks } from "../projects/entity-presence.js";
import {
  createProject,
  DEFAULT_PROJECT_ID,
  deleteLinksForEntity,
  deleteProject,
  deleteProjectLink,
  linkEntity,
  setEntityProjects,
  unlinkEntity,
} from "../projects/store.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { closeVaultRuntimeForTests, getVaultService, setVaultRuntimeOptionsForTests } from "./runtime.js";
import type { VaultService } from "./service.js";
import type { VaultAuthorizationContext } from "./types.js";

function operatorContext(): VaultAuthorizationContext {
  return {
    principalType: "operator",
    principalId: "operator-ui",
    consumer: "operator-ui",
    purpose: "vault management",
    operator: true,
  };
}

function agentContext(agentId: string, projectId?: string, sessionSuffix = "1"): VaultAuthorizationContext {
  return {
    principalType: "agent",
    principalId: agentId,
    agentId,
    projectId,
    sessionKey: `agent:${agentId}:test:membership-${sessionSuffix}`,
    runtimeIdentity: "uid:22001",
    consumer: "exec",
    purpose: "run agent-authored commands with vault references",
    sandboxed: false,
    passthrough: false,
  };
}

describe("Vault session invalidation on agent and project membership changes", () => {
  let root: string;
  let service: VaultService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-vault-membership-"));
    clearProjectEntityPresenceChecks();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(path.join(root, "1p.db"));
    setVaultRuntimeOptionsForTests({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "key-1",
        keys: { "key-1": Buffer.alloc(32, 7) },
        protection: "memory",
      }),
    });
    service = await getVaultService();
  });

  afterEach(() => {
    closeVaultRuntimeForTests();
    clearProjectEntityPresenceChecks();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function createItem(title: string) {
    return await service.createItem(operatorContext(), {
      metadata: { kind: "api-key", title, tags: [], aliases: [] },
      material: Buffer.from(`synthetic-${title}-secret`), // secret-scan-ok
    });
  }

  async function openCommandSession(context: VaultAuthorizationContext, itemId: string) {
    const requested = await service.requestUse(context, {
      itemId,
      policy: { protocol: "command" },
    });
    const opened = await service.openUseSession(context, { bindingId: requested.binding.id });
    return { context, opened, bindingId: requested.binding.id };
  }

  it("ends an ordinary agent's running sessions when the agent is removed while leaving grants, bindings, and peers intact", async () => {
    const alpha = createProject({ name: "Alpha" });
    linkEntity("agent", "worker-a", alpha.id);
    linkEntity("agent", "worker-b", alpha.id);

    const projectItem = await createItem("project-key");
    const directItem = await createItem("direct-key");
    await service.grantItem(operatorContext(), {
      itemId: projectItem.id,
      principalType: "project",
      principalId: alpha.id,
      actions: ["discover", "use"],
    });
    await service.grantItem(operatorContext(), {
      itemId: directItem.id,
      principalType: "agent",
      principalId: "worker-a",
      actions: ["discover", "use"],
    });

    const aProject = await openCommandSession(agentContext("worker-a", alpha.id, "proj"), projectItem.id);
    const aDirect = await openCommandSession(agentContext("worker-a", undefined, "direct"), directItem.id);
    const bProject = await openCommandSession(agentContext("worker-b", alpha.id, "peer"), projectItem.id);

    await endWorkOfRemovedAgent("worker-a");

    await expect(service.authorizeUseSession(aProject.opened.capability, aProject.context)).rejects.toThrow(
      /invalid or released/i,
    );
    await expect(service.authorizeUseSession(aDirect.opened.capability, aDirect.context)).rejects.toThrow(
      /invalid or released/i,
    );
    await expect(service.authorizeUseSession(bProject.opened.capability, bProject.context)).resolves.toMatchObject({
      session: { id: bProject.opened.session.id },
    });
    // Grants and bindings stay as they were before the removal.
    expect(await service.listItemGrants(operatorContext(), directItem.id)).toHaveLength(1);
    await expect(service.getAvailableUseBinding(aDirect.context, aDirect.bindingId)).resolves.toMatchObject({
      id: aDirect.bindingId,
    });
  });

  it("also ends ordinary-agent sessions through forgetHarnessRecipient without touching ordinary grants or bindings", async () => {
    const directItem = await createItem("remove-record-key");
    await service.grantItem(operatorContext(), {
      itemId: directItem.id,
      principalType: "agent",
      principalId: "worker-a",
      actions: ["discover", "use"],
    });
    const session = await openCommandSession(agentContext("worker-a"), directItem.id);

    expect(await service.forgetHarnessRecipient("worker-a")).toBe(0);

    await expect(service.authorizeUseSession(session.opened.capability, session.context)).rejects.toThrow(
      /invalid or released/i,
    );
    expect(await service.listItemGrants(operatorContext(), directItem.id)).toHaveLength(1);
    await expect(service.getAvailableUseBinding(session.context, session.bindingId)).resolves.toMatchObject({
      id: session.bindingId,
    });
  });

  it("ends running sessions in a deleted project unless another grant still covers the use", async () => {
    const alpha = createProject({ name: "Alpha" });
    const beta = createProject({ name: "Beta" });
    linkEntity("agent", "worker-a", [alpha.id, beta.id]);

    const alphaOnlyItem = await createItem("alpha-only");
    const alsoDirectItem = await createItem("alpha-plus-direct");
    const betaItem = await createItem("beta-only");

    await service.grantItem(operatorContext(), {
      itemId: alphaOnlyItem.id,
      principalType: "project",
      principalId: alpha.id,
      actions: ["discover", "use"],
    });
    await service.grantItem(operatorContext(), {
      itemId: alsoDirectItem.id,
      principalType: "project",
      principalId: alpha.id,
      actions: ["discover", "use"],
    });
    await service.grantItem(operatorContext(), {
      itemId: alsoDirectItem.id,
      principalType: "agent",
      principalId: "worker-a",
      actions: ["discover", "use"],
    });
    await service.grantItem(operatorContext(), {
      itemId: betaItem.id,
      principalType: "project",
      principalId: beta.id,
      actions: ["discover", "use"],
    });

    const alphaOnly = await openCommandSession(agentContext("worker-a", alpha.id, "alpha-only"), alphaOnlyItem.id);
    const alsoDirect = await openCommandSession(agentContext("worker-a", alpha.id, "also-direct"), alsoDirectItem.id);
    const betaSession = await openCommandSession(agentContext("worker-a", beta.id, "beta"), betaItem.id);

    deleteProject(alpha.id);

    await expect(service.authorizeUseSession(alphaOnly.opened.capability, alphaOnly.context)).rejects.toThrow(
      /invalid or released/i,
    );
    await expect(service.authorizeUseSession(alsoDirect.opened.capability, alsoDirect.context)).resolves.toMatchObject({
      session: { id: alsoDirect.opened.session.id },
    });
    await expect(
      service.authorizeUseSession(betaSession.opened.capability, betaSession.context),
    ).resolves.toMatchObject({
      session: { id: betaSession.opened.session.id },
    });
    // Grants and bindings stay untouched.
    expect(await service.listItemGrants(operatorContext(), alphaOnlyItem.id)).toHaveLength(1);
    await expect(service.getAvailableUseBinding(alphaOnly.context, alphaOnly.bindingId)).resolves.toMatchObject({
      id: alphaOnly.bindingId,
    });
  });

  it("ends an unlinked agent's running sessions in that project unless another grant still covers the use", async () => {
    const alpha = createProject({ name: "Alpha" });
    const beta = createProject({ name: "Beta" });
    linkEntity("agent", "worker-a", [alpha.id, beta.id]);
    linkEntity("agent", "worker-b", alpha.id);

    const projectGranted = await createItem("project-granted");
    const projectScopedAgentGrant = await createItem("project-scoped-agent");
    const trustedAgentsItem = await createItem("trusted-agents-key");
    const betaItem = await createItem("beta-key");

    await service.grantItem(operatorContext(), {
      itemId: projectGranted.id,
      principalType: "project",
      principalId: alpha.id,
      actions: ["discover", "use"],
    });
    await service.grantItem(operatorContext(), {
      itemId: projectScopedAgentGrant.id,
      principalType: "agent",
      principalId: "worker-a",
      projectId: alpha.id,
      actions: ["discover", "use"],
    });
    await service.grantItem(operatorContext(), {
      itemId: trustedAgentsItem.id,
      principalType: "trusted-agents",
      actions: ["discover", "use"],
    });
    await service.grantItem(operatorContext(), {
      itemId: betaItem.id,
      principalType: "project",
      principalId: beta.id,
      actions: ["discover", "use"],
    });

    const aAlphaProject = await openCommandSession(agentContext("worker-a", alpha.id, "a-proj"), projectGranted.id);
    const aAlphaScoped = await openCommandSession(
      agentContext("worker-a", alpha.id, "a-scoped"),
      projectScopedAgentGrant.id,
    );
    const aAlphaTrusted = await openCommandSession(agentContext("worker-a", alpha.id, "a-trust"), trustedAgentsItem.id);
    const aBeta = await openCommandSession(agentContext("worker-a", beta.id, "a-beta"), betaItem.id);
    const bAlpha = await openCommandSession(agentContext("worker-b", alpha.id, "b-proj"), projectGranted.id);

    unlinkEntity("agent", "worker-a", alpha.id);

    await expect(service.authorizeUseSession(aAlphaProject.opened.capability, aAlphaProject.context)).rejects.toThrow(
      /invalid or released/i,
    );
    await expect(service.authorizeUseSession(aAlphaScoped.opened.capability, aAlphaScoped.context)).rejects.toThrow(
      /invalid or released/i,
    );
    // Still covered by unscoped trusted-agents grant, different project, or different agent.
    await expect(
      service.authorizeUseSession(aAlphaTrusted.opened.capability, aAlphaTrusted.context),
    ).resolves.toMatchObject({ session: { id: aAlphaTrusted.opened.session.id } });
    await expect(service.authorizeUseSession(aBeta.opened.capability, aBeta.context)).resolves.toMatchObject({
      session: { id: aBeta.opened.session.id },
    });
    await expect(service.authorizeUseSession(bAlpha.opened.capability, bAlpha.context)).resolves.toMatchObject({
      session: { id: bAlpha.opened.session.id },
    });
    // Grants and bindings stay untouched.
    expect(await service.listItemGrants(operatorContext(), projectGranted.id)).toHaveLength(1);
    expect(await service.listItemGrants(operatorContext(), projectScopedAgentGrant.id)).toHaveLength(1);
  });

  it("ends running sessions in projects dropped via setEntityProjects when no other grant covers the use", async () => {
    const alpha = createProject({ name: "Alpha" });
    const beta = createProject({ name: "Beta" });
    linkEntity("agent", "worker-a", [alpha.id, beta.id]);

    const alphaItem = await createItem("set-alpha");
    const betaItem = await createItem("set-beta");
    await service.grantItem(operatorContext(), {
      itemId: alphaItem.id,
      principalType: "project",
      principalId: alpha.id,
      actions: ["discover", "use"],
    });
    await service.grantItem(operatorContext(), {
      itemId: betaItem.id,
      principalType: "project",
      principalId: beta.id,
      actions: ["discover", "use"],
    });

    const aAlpha = await openCommandSession(agentContext("worker-a", alpha.id, "set-a"), alphaItem.id);
    const aBeta = await openCommandSession(agentContext("worker-a", beta.id, "set-b"), betaItem.id);

    setEntityProjects("agent", "worker-a", [beta.id]);

    await expect(service.authorizeUseSession(aAlpha.opened.capability, aAlpha.context)).rejects.toThrow(
      /invalid or released/i,
    );
    await expect(service.authorizeUseSession(aBeta.opened.capability, aBeta.context)).resolves.toMatchObject({
      session: { id: aBeta.opened.session.id },
    });
  });

  it("preserves untouched project sessions on additive setEntityProjects and rejects blank agentId filters", async () => {
    const alpha = createProject({ name: "Alpha" });
    const beta = createProject({ name: "Beta" });
    linkEntity("agent", "worker-a", alpha.id);
    linkEntity("agent", "worker-b", alpha.id);

    const defaultItem = await createItem("default-project-key");
    const alphaItem = await createItem("alpha-project-key");
    await service.grantItem(operatorContext(), {
      itemId: defaultItem.id,
      principalType: "project",
      principalId: DEFAULT_PROJECT_ID,
      actions: ["discover", "use"],
    });
    await service.grantItem(operatorContext(), {
      itemId: alphaItem.id,
      principalType: "project",
      principalId: alpha.id,
      actions: ["discover", "use"],
    });

    const aDefault = await openCommandSession(agentContext("worker-a", DEFAULT_PROJECT_ID, "def"), defaultItem.id);
    const bAlpha = await openCommandSession(agentContext("worker-b", alpha.id, "peer"), alphaItem.id);

    // Adding beta must not invalidate an existing DEFAULT_PROJECT_ID session.
    setEntityProjects("agent", "worker-a", [alpha.id, beta.id]);
    await expect(service.authorizeUseSession(aDefault.opened.capability, aDefault.context)).resolves.toMatchObject({
      session: { id: aDefault.opened.session.id },
    });

    // Blank agentId must fail closed (0 invalidated) rather than widening to all agents.
    expect(service.invalidateProjectSessions({ agentId: "", allProjects: true })).toBe(0);
    expect(service.invalidateProjectSessions({ agentId: "   ", projectIds: [alpha.id] })).toBe(0);
    expect(service.invalidateProjectSessions({ allProjects: true })).toBe(0);
    await expect(service.authorizeUseSession(bAlpha.opened.capability, bAlpha.context)).resolves.toMatchObject({
      session: { id: bAlpha.opened.session.id },
    });
  });

  it("ends uncovered sessions on deleteProjectLink and deleteLinksForEntity", async () => {
    const alpha = createProject({ name: "Alpha" });
    const beta = createProject({ name: "Beta" });
    linkEntity("agent", "worker-a", [alpha.id, beta.id]);
    linkEntity("agent", "worker-b", alpha.id);

    const alphaItem = await createItem("link-delete-alpha");
    const betaItem = await createItem("delete-links-beta");
    await service.grantItem(operatorContext(), {
      itemId: alphaItem.id,
      principalType: "project",
      principalId: alpha.id,
      actions: ["discover", "use"],
    });
    await service.grantItem(operatorContext(), {
      itemId: betaItem.id,
      principalType: "project",
      principalId: beta.id,
      actions: ["discover", "use"],
    });

    const aAlpha = await openCommandSession(agentContext("worker-a", alpha.id, "ld-a"), alphaItem.id);
    const aBeta = await openCommandSession(agentContext("worker-a", beta.id, "dl-b"), betaItem.id);
    const bAlpha = await openCommandSession(agentContext("worker-b", alpha.id, "ld-peer"), alphaItem.id);

    expect(deleteProjectLink(alpha.id, "agent", "worker-a")).toBe(true);
    await expect(service.authorizeUseSession(aAlpha.opened.capability, aAlpha.context)).rejects.toThrow(
      /invalid or released/i,
    );
    await expect(service.authorizeUseSession(aBeta.opened.capability, aBeta.context)).resolves.toMatchObject({
      session: { id: aBeta.opened.session.id },
    });
    await expect(service.authorizeUseSession(bAlpha.opened.capability, bAlpha.context)).resolves.toMatchObject({
      session: { id: bAlpha.opened.session.id },
    });

    deleteLinksForEntity("agent", "worker-a");
    await expect(service.authorizeUseSession(aBeta.opened.capability, aBeta.context)).rejects.toThrow(
      /invalid or released/i,
    );
    await expect(service.authorizeUseSession(bAlpha.opened.capability, bAlpha.context)).resolves.toMatchObject({
      session: { id: bAlpha.opened.session.id },
    });
  });
});
