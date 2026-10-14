/**
 * Characterisation pins for `user-prompt-vault.ts`, written by chunk 18 before
 * the module moves into the runtime. The migration suite drives it end to end
 * and pins the four behaviours that matter to a migration; the source-id
 * grammar, the metadata defaults, the tag and alias sets and the exact grant
 * action list are contract for `oc_vault` and the browser capture page and had
 * no case of their own.
 *
 * Fixture values are obvious placeholders; nothing here is a credential shape.
 */
import * as fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { invalidateSandboxCache } from "../../runtime/src/agents/sandbox/sandboxed-agents.js";
import { StaticVaultKeyProvider } from "../../runtime/src/vault/key-provider.js";
import { VaultService } from "../../runtime/src/vault/service.js";
import { VaultStore } from "../../runtime/src/vault/store.js";
import type { VaultAuthorizationContext } from "../../runtime/src/vault/types.js";
import { InvalidCredentialNameError } from "../../runtime/src/vault/user-prompt-credentials.js";
import {
  agentImportedVaultSourceId,
  saveAgentImportedVaultCredential,
  saveUserPromptVaultCredential,
  userPromptVaultSourceId,
} from "../../runtime/src/vault/user-prompt-vault.js";

const PLACEHOLDER = "not-a-real-secret-0000";

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "test-operator",
  consumer: "user-prompt-vault-test",
  purpose: "pin the persisted shape",
  operator: true,
};

const config = {
  agents: {
    list: [
      { id: "main", name: "Alice", default: true },
      { id: "worker-a", name: "Ada" },
      { id: "jailed", sandbox: { mode: "all" as const } },
      { id: "passthrough" },
    ],
  },
};

let root: string;
let store: VaultStore;
let service: VaultService;
let previousConfigPath: string | undefined;
let previousStateDir: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "user-prompt-vault-"));
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(root, "1p.json");
  process.env.PLAYER_ONE_STATE_DIR = root;
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, JSON.stringify(config));
  invalidateSandboxCache();
  store = new VaultStore({
    dbPath: path.join(root, "vault.db"),
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "test-v1",
      keys: { "test-v1": Buffer.alloc(32, 11) },
      protection: "memory",
    }),
  });
  service = new VaultService({ store });
  await service.initialize();
});

afterEach(async () => {
  store.close();
  invalidateSandboxCache();
  if (previousConfigPath === undefined) delete process.env.PLAYER_ONE_CONFIG_PATH;
  else process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
});

describe("vault source-id grammar", () => {
  it("is exactly the two documented forms, case-folded and percent-encoded", () => {
    expect(userPromptVaultSourceId("Service-API-Key")).toBe("user-prompt:service-api-key");
    expect(userPromptVaultSourceId("Service-API-Key", "project-a")).toBe(
      "user-prompt:project:project-a:service-api-key",
    );
    expect(userPromptVaultSourceId("key", "  ")).toBe("user-prompt:key");
    expect(userPromptVaultSourceId("key", "a project/with slashes")).toBe(
      "user-prompt:project:a%20project%2Fwith%20slashes:key",
    );
    expect(agentImportedVaultSourceId("Key", "worker-a", "project-a")).toBe(
      "agent-import:project:project-a:agent:worker-a:key",
    );
    expect(agentImportedVaultSourceId("key", "worker/a", "project a")).toBe(
      "agent-import:project:project%20a:agent:worker%2Fa:key",
    );
  });

  it("runs the name guard before building either id", () => {
    expect(() => userPromptVaultSourceId("../escape")).toThrow(InvalidCredentialNameError);
    expect(() => agentImportedVaultSourceId("../escape", "worker-a", "project-a")).toThrow(
      InvalidCredentialNameError,
    );
  });
});

describe("saving a user-prompt credential into the vault", () => {
  it("defaults the kind, the exposure, the title and the tag set", async () => {
    const saved = await saveUserPromptVaultCredential(
      { name: "Service-API-Key", value: PLACEHOLDER, fieldId: "api-key" },
      { service, context: operator },
    );

    expect(saved.name).toBe("service-api-key");
    expect(saved.ref).toEqual({ source: "vault", provider: "player-one", id: saved.item.id });
    expect(saved.rotated).toBe(false);
    expect(saved.grantedToAgent).toBe(false);
    expect(saved.item.metadata.kind).toBe("secret-text");
    expect(saved.item.metadata.exposure).toBe("secure-only");
    expect(saved.item.metadata.title).toBe("service-api-key");
    expect(saved.item.metadata.tags).toEqual(["user-prompt", "user-supplied"]);
    expect(saved.item.metadata.aliases).toEqual(["service-api-key", "Service-API-Key", "api-key"]);
    expect(saved.item.metadata.provenance).toMatchObject({
      sourceType: "user-prompt",
      sourceId: "user-prompt:service-api-key",
      sourceName: "service-api-key",
    });
  });

  it("refuses an unsupported kind and an empty value", async () => {
    await expect(
      saveUserPromptVaultCredential(
        { name: "bad-kind", value: PLACEHOLDER, kind: "not-a-kind" },
        { service, context: operator },
      ),
    ).rejects.toThrow("Unsupported vault item kind.");
    await expect(
      saveUserPromptVaultCredential({ name: "empty", value: "" }, { service, context: operator }),
    ).rejects.toThrow("Credential value must be a non-empty string.");
    await expect(
      saveUserPromptVaultCredential(
        { name: "empty", value: new Uint8Array(0) },
        { service, context: operator },
      ),
    ).rejects.toThrow("Credential value must be a non-empty string.");
    // Control: the same name with a value does save, so the refusals above are
    // the guards and not the fixture.
    const saved = await saveUserPromptVaultCredential(
      { name: "empty", value: PLACEHOLDER },
      { service, context: operator },
    );
    expect(saved.item.id).toBeTruthy();
  });

  it("rotates an existing same-source item in place and merges tags and aliases", async () => {
    const first = await saveUserPromptVaultCredential(
      { name: "rotating", value: `${PLACEHOLDER}-one`, tags: ["from-first"], aliases: ["alpha"] },
      { service, context: operator },
    );
    const second = await saveUserPromptVaultCredential(
      { name: "rotating", value: `${PLACEHOLDER}-two`, tags: ["from-second"], aliases: ["beta"] },
      { service, context: operator },
    );

    expect(second.rotated).toBe(true);
    expect(second.item.id).toBe(first.item.id);
    expect(second.item.metadata.tags).toEqual([
      "user-prompt",
      "user-supplied",
      "from-first",
      "from-second",
    ]);
    expect(second.item.metadata.aliases).toEqual(["rotating", "alpha", "beta"]);
  });

  it("accepts a title, description, kind and exposure and keeps them on rotation", async () => {
    await saveUserPromptVaultCredential(
      {
        name: "noted",
        value: PLACEHOLDER,
        title: "  Ops runbook  ",
        description: "  what it is for  ",
        kind: "secure-note",
        exposure: "legacy-exposed",
      },
      { service, context: operator },
    );
    const rotated = await saveUserPromptVaultCredential(
      { name: "noted", value: `${PLACEHOLDER}-again` },
      { service, context: operator },
    );

    expect(rotated.item.metadata.title).toBe("Ops runbook");
    expect(rotated.item.metadata.description).toBe("what it is for");
    expect(rotated.item.metadata.kind).toBe("secure-note");
    expect(rotated.item.metadata.exposure).toBe("legacy-exposed");
  });
});

describe("granting the saving agent", () => {
  it("gives an eligible agent exactly discover/use/manage/share/delete", async () => {
    const saved = await saveUserPromptVaultCredential(
      { name: "agent-owned", value: PLACEHOLDER, agentId: "worker-a", projectId: "project-a" },
      { service, context: operator },
    );

    expect(saved.grantedToAgent).toBe(true);
    const grants = await service.listItemGrants(operator, saved.item.id);
    const agentGrant = grants.find(
      (grant) => grant.principalType === "agent" && grant.principalId === "worker-a",
    );
    expect(agentGrant?.effect).toBe("allow");
    expect(agentGrant?.projectId).toBe("project-a");
    expect(agentGrant?.actions).toEqual(["discover", "use", "manage", "share", "delete"]);
    expect(saved.item.metadata.provenance?.consumers).toEqual(["worker-a"]);
  });

  // Vault hardening (DECISIONS 39): a secret typed into a user_prompt field is
  // never model-readable, so a captured secure-note gets the same use-only
  // grant as a credential. The read grant this case used to pin was the hole.
  it("adds no read to the action list, not even for a secure-note", async () => {
    const saved = await saveUserPromptVaultCredential(
      {
        name: "agent-note",
        value: PLACEHOLDER,
        agentId: "worker-a",
        projectId: "project-a",
        kind: "secure-note",
      },
      { service, context: operator },
    );

    const grants = await service.listItemGrants(operator, saved.item.id);
    const agentGrant = grants.find(
      (grant) => grant.principalType === "agent" && grant.principalId === "worker-a",
    );
    expect(agentGrant?.actions).toEqual(["discover", "use", "manage", "share", "delete"]);
  });

  it("grants nothing to a sandboxed or passthrough agent", async () => {
    for (const agentId of ["jailed", "passthrough"]) {
      const saved = await saveUserPromptVaultCredential(
        { name: `ineligible-${agentId}`, value: PLACEHOLDER, agentId, projectId: "project-a" },
        { service, context: operator },
      );
      expect(saved.grantedToAgent, agentId).toBe(false);
      const grants = await service.listItemGrants(operator, saved.item.id);
      expect(
        grants.some((grant) => grant.principalType === "agent" && grant.principalId === agentId),
        agentId,
      ).toBe(false);
    }
    // Control: an eligible agent on the same fixture IS granted.
    const eligible = await saveUserPromptVaultCredential(
      { name: "eligible", value: PLACEHOLDER, agentId: "worker-a", projectId: "project-a" },
      { service, context: operator },
    );
    expect(eligible.grantedToAgent).toBe(true);
  });
});

describe("the agent-import route", () => {
  it("requires an eligible agent and a current project", async () => {
    await expect(
      saveAgentImportedVaultCredential(
        { name: "no-agent", value: PLACEHOLDER, projectId: "project-a" },
        { service, context: operator },
      ),
    ).rejects.toThrow("Agent vault import requires an eligible agent and current project.");
    await expect(
      saveAgentImportedVaultCredential(
        { name: "no-project", value: PLACEHOLDER, agentId: "worker-a" },
        { service, context: operator },
      ),
    ).rejects.toThrow("Agent vault import requires an eligible agent and current project.");
    await expect(
      saveAgentImportedVaultCredential(
        { name: "sandboxed", value: PLACEHOLDER, agentId: "jailed", projectId: "project-a" },
        { service, context: operator },
      ),
    ).rejects.toThrow("Agent vault import requires an eligible agent and current project.");
  });

  it("tags the item agent-import rather than user-prompt", async () => {
    const saved = await saveAgentImportedVaultCredential(
      { name: "from-command", value: PLACEHOLDER, agentId: "worker-a", projectId: "project-a" },
      { service, context: operator },
    );

    expect(saved.item.metadata.tags).toEqual(["agent-import"]);
    expect(saved.item.metadata.provenance).toMatchObject({
      sourceType: "agent-import",
      sourceId: "agent-import:project:project-a:agent:worker-a:from-command",
    });
  });
});
