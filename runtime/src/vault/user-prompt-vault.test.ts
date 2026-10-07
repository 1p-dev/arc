/**
 * The three user_prompt vault weaknesses fixed outright under DECISIONS 39
 * (planning/ui-cards/lanes/vault-hardening.md): name takeover, kind change on
 * replace, readable kinds. Every case runs through the real store and service
 * on a temp directory; the agent eligibility answers come from a real config
 * file, as they do in production.
 *
 * Fixture values are obvious placeholders; nothing here is a credential shape.
 */
import * as fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { invalidateSandboxCache } from "../agents/sandbox/sandboxed-agents.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext } from "./types.js";
import {
  saveUserPromptVaultCredential,
  VaultCredentialKindChangeError,
  VaultCredentialNameOwnedError,
} from "./user-prompt-vault.js";

const PLACEHOLDER = "not-a-real-secret-0000";

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "operator-ui",
  consumer: "vault-capture",
  purpose: "store user-supplied secret material",
  operator: true,
};

const config = {
  agents: {
    list: [
      { id: "main", name: "Alice", default: true },
      { id: "worker-a", name: "Ada" },
      { id: "worker-b", name: "Bob" },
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
  root = await mkdtemp(path.join(os.tmpdir(), "user-prompt-vault-hardening-"));
  previousConfigPath = process.env.EASY_CONFIG_PATH;
  previousStateDir = process.env.EASY_STATE_DIR;
  process.env.EASY_CONFIG_PATH = path.join(root, "openclaw.json");
  process.env.EASY_STATE_DIR = root;
  fs.writeFileSync(process.env.EASY_CONFIG_PATH, JSON.stringify(config));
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
  if (previousConfigPath === undefined) delete process.env.EASY_CONFIG_PATH;
  else process.env.EASY_CONFIG_PATH = previousConfigPath;
  if (previousStateDir === undefined) delete process.env.EASY_STATE_DIR;
  else process.env.EASY_STATE_DIR = previousStateDir;
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
});

/** The browser capture route's call shape (gateway/easy-http/handler.ts, operation "user-prompt"). */
function capture(input: {
  name: string;
  value: string;
  agentId?: string;
  projectId?: string;
  kind?: string;
  fieldId?: string;
}) {
  return saveUserPromptVaultCredential(
    { fieldId: "secret-field", ...input },
    { service, context: { ...operator, projectId: input.projectId } },
  );
}

async function agentGrant(itemId: string, agentId: string) {
  const grants = await service.listItemGrants(operator, itemId);
  return grants.find((grant) => grant.principalType === "agent" && grant.principalId === agentId);
}

describe("weakness 1: name takeover", () => {
  it("refuses another agent's capture under a name the first agent owns, and leaves that secret untouched", async () => {
    const first = await capture({
      name: "shared-api",
      value: `${PLACEHOLDER}-one`,
      agentId: "worker-a",
      projectId: "project-a",
    });
    expect(first.rotated).toBe(false);
    expect(first.item.creator).toEqual({ principalType: "agent", principalId: "worker-a", projectId: "project-a" });

    await expect(
      capture({ name: "shared-api", value: `${PLACEHOLDER}-two`, agentId: "worker-b", projectId: "project-a" }),
    ).rejects.toBeInstanceOf(VaultCredentialNameOwnedError);

    const after = await service.getManagedItem(operator, first.item.id);
    expect(after.currentVersion).toBe(1);
    expect(after.materialFingerprint).toBe(first.item.materialFingerprint);
    expect(await agentGrant(first.item.id, "worker-b")).toBeUndefined();
    expect(await agentGrant(first.item.id, "worker-a")).toBeDefined();
  });

  it("lets the owning agent rotate its own name in place (control)", async () => {
    const first = await capture({ name: "own-api", value: `${PLACEHOLDER}-one`, agentId: "worker-a", projectId: "p" });
    const second = await capture({ name: "own-api", value: `${PLACEHOLDER}-two`, agentId: "worker-a", projectId: "p" });

    expect(second.rotated).toBe(true);
    expect(second.item.id).toBe(first.item.id);
    expect(second.item.currentVersion).toBe(2);
    expect(second.item.materialFingerprint).not.toBe(first.item.materialFingerprint);
  });

  it("refuses an agent that cannot hold vault items from rotating any existing name, its own included", async () => {
    await capture({ name: "owned-by-ada", value: PLACEHOLDER, agentId: "worker-a", projectId: "project-a" });
    const jailedFirst = await capture({ name: "from-jail", value: PLACEHOLDER, agentId: "jailed", projectId: "project-a" });
    expect(jailedFirst.grantedToAgent).toBe(false);

    for (const agentId of ["jailed", "passthrough"]) {
      await expect(
        capture({ name: "owned-by-ada", value: `${PLACEHOLDER}-x`, agentId, projectId: "project-a" }),
        agentId,
      ).rejects.toBeInstanceOf(VaultCredentialNameOwnedError);
      await expect(
        capture({ name: "from-jail", value: `${PLACEHOLDER}-y`, agentId, projectId: "project-a" }),
        agentId,
      ).rejects.toBeInstanceOf(VaultCredentialNameOwnedError);
    }
    expect((await service.getManagedItem(operator, jailedFirst.item.id)).currentVersion).toBe(1);
  });

  it("keeps operator captures and agent captures out of each other's names", async () => {
    const ops = await capture({ name: "ops-name", value: `${PLACEHOLDER}-one`, projectId: "project-a" });
    expect(ops.item.creator.principalType).toBe("operator");
    const agentOwned = await capture({
      name: "agent-name",
      value: PLACEHOLDER,
      agentId: "worker-a",
      projectId: "project-a",
    });

    // The operator (no agent on the capture) rotates its own item.
    const opsAgain = await capture({ name: "ops-name", value: `${PLACEHOLDER}-two`, projectId: "project-a" });
    expect(opsAgain.rotated).toBe(true);
    expect(opsAgain.item.id).toBe(ops.item.id);

    // Neither side can rotate the other's.
    await expect(
      capture({ name: "ops-name", value: `${PLACEHOLDER}-three`, agentId: "worker-a", projectId: "project-a" }),
    ).rejects.toBeInstanceOf(VaultCredentialNameOwnedError);
    await expect(
      capture({ name: "agent-name", value: `${PLACEHOLDER}-three`, projectId: "project-a" }),
    ).rejects.toBeInstanceOf(VaultCredentialNameOwnedError);
    expect((await service.getManagedItem(operator, agentOwned.item.id)).currentVersion).toBe(1);
  });

  it("scopes a name to its project, so the same name in another project is a new item (control)", async () => {
    const inA = await capture({ name: "scoped", value: PLACEHOLDER, agentId: "worker-a", projectId: "project-a" });
    const inB = await capture({ name: "scoped", value: PLACEHOLDER, agentId: "worker-b", projectId: "project-b" });

    expect(inB.rotated).toBe(false);
    expect(inB.item.id).not.toBe(inA.item.id);
    expect(inB.item.metadata.provenance?.sourceId).toBe("user-prompt:project:project-b:scoped");
  });

  it("names the owner in the refusal without revealing anything else", async () => {
    await capture({ name: "named", value: PLACEHOLDER, agentId: "worker-a", projectId: "project-a" });
    const refusal = await capture({
      name: "named",
      value: `${PLACEHOLDER}-x`,
      agentId: "worker-b",
      projectId: "project-a",
    }).catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(VaultCredentialNameOwnedError);
    const message = (refusal as Error).message;
    expect(message).toContain('"named"');
    expect(message).toContain("worker-a");
    expect(message).not.toContain(PLACEHOLDER);
  });
});

describe("weakness 2: kind change on replace", () => {
  it("refuses a re-capture that names a different kind, and the item keeps its kind", async () => {
    const first = await capture({
      name: "typed",
      value: `${PLACEHOLDER}-one`,
      agentId: "worker-a",
      projectId: "project-a",
      kind: "api-key",
    });
    expect(first.item.metadata.kind).toBe("api-key");

    await expect(
      capture({
        name: "typed",
        value: `${PLACEHOLDER}-two`,
        agentId: "worker-a",
        projectId: "project-a",
        kind: "secure-note",
      }),
    ).rejects.toBeInstanceOf(VaultCredentialKindChangeError);

    const after = await service.getManagedItem(operator, first.item.id);
    expect(after.metadata.kind).toBe("api-key");
    expect(after.currentVersion).toBe(1);
  });

  it("keeps the kind when a re-capture names none (control: the capture route omits it unless the prompt set it)", async () => {
    await capture({ name: "pw", value: `${PLACEHOLDER}-one`, agentId: "worker-a", projectId: "p", kind: "password" });
    const rotated = await capture({ name: "pw", value: `${PLACEHOLDER}-two`, agentId: "worker-a", projectId: "p" });

    expect(rotated.rotated).toBe(true);
    expect(rotated.item.metadata.kind).toBe("password");
  });

  it("rotates when a re-capture repeats the kind (control)", async () => {
    await capture({ name: "same", value: `${PLACEHOLDER}-one`, agentId: "worker-a", projectId: "p", kind: "password" });
    const rotated = await capture({
      name: "same",
      value: `${PLACEHOLDER}-two`,
      agentId: "worker-a",
      projectId: "p",
      kind: "password",
    });

    expect(rotated.rotated).toBe(true);
    expect(rotated.item.currentVersion).toBe(2);
    expect(rotated.item.metadata.kind).toBe("password");
  });

  it("uses the caller's default kind only for a new item (generate asks for api-key, the capture route for secret-text)", async () => {
    const created = await saveUserPromptVaultCredential(
      { name: "defaulted", value: PLACEHOLDER, agentId: "worker-a", projectId: "p", defaultKind: "api-key" },
      { service, context: { ...operator, projectId: "p" } },
    );
    expect(created.item.metadata.kind).toBe("api-key");

    const noted = await capture({ name: "note", value: PLACEHOLDER, agentId: "worker-a", projectId: "p", kind: "secure-note" });
    const rotated = await saveUserPromptVaultCredential(
      { name: "note", value: `${PLACEHOLDER}-two`, agentId: "worker-a", projectId: "p", defaultKind: "api-key" },
      { service, context: { ...operator, projectId: "p" } },
    );
    expect(rotated.item.id).toBe(noted.item.id);
    expect(rotated.item.metadata.kind).toBe("secure-note");
  });
});
