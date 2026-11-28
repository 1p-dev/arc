/**
 * The three user_prompt vault weaknesses fixed outright under DECISIONS 39
 * (private-repo/1p/plans/ui-cards/): name takeover, kind change on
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
import { VaultReservedTagError } from "./provenance.js";
import { VaultAccessDeniedError, VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext } from "./types.js";
import {
  saveAgentImportedVaultCredential,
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
  if (previousConfigPath === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
  }
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
});

/** The browser capture route's call shape (gateway/player-one-http/handler.ts, operation "user-prompt"). */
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

const worker = (overrides: Partial<VaultAuthorizationContext> = {}): VaultAuthorizationContext => ({
  principalType: "agent",
  principalId: "worker-a",
  agentId: "worker-a",
  projectId: "project-a",
  sessionKey: "agent:worker-a:webchat:test",
  runtimeIdentity: "uid:22001",
  consumer: "oc_vault",
  purpose: "test",
  sandboxed: false,
  passthrough: false,
  ...overrides,
});

async function denial(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof VaultAccessDeniedError) {
      return error.reason;
    }
    throw error;
  }
  return undefined;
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
    const jailedFirst = await capture({
      name: "from-jail",
      value: PLACEHOLDER,
      agentId: "jailed",
      projectId: "project-a",
    });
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

    const noted = await capture({
      name: "note",
      value: PLACEHOLDER,
      agentId: "worker-a",
      projectId: "p",
      kind: "secure-note",
    });
    const rotated = await saveUserPromptVaultCredential(
      { name: "note", value: `${PLACEHOLDER}-two`, agentId: "worker-a", projectId: "p", defaultKind: "api-key" },
      { service, context: { ...operator, projectId: "p" } },
    );
    expect(rotated.item.id).toBe(noted.item.id);
    expect(rotated.item.metadata.kind).toBe("secure-note");
  });
});

describe("weakness 3: readable kinds", () => {
  const NOTE = "captured-note-text-not-a-secret";

  async function capturedNote(name = "captured-note") {
    const saved = await capture({
      name,
      value: NOTE,
      agentId: "worker-a",
      projectId: "project-a",
      kind: "secure-note",
    });
    expect(saved.grantedToAgent).toBe(true);
    return saved;
  }

  /** An old capture's grant row: the read the pre-fix code wrote for a secure-note. */
  function strayReadGrant(itemId: string) {
    store.addGrant({
      itemId,
      principalType: "agent",
      principalId: "worker-a",
      projectId: "project-a",
      actions: ["read"],
      createdBy: { principalType: "operator", principalId: "operator-ui" },
    });
  }

  it("grants the owning agent no read on a captured secure-note", async () => {
    const saved = await capturedNote();
    const grant = await agentGrant(saved.item.id, "worker-a");
    expect(grant?.actions).toEqual(["discover", "use", "manage", "share", "delete"]);
    const grants = await service.listItemGrants(operator, saved.item.id);
    expect(grants.every((entry) => !entry.actions.includes("read"))).toBe(true);
  });

  it("denies the agent read path on a captured secure-note even with a stray read grant row", async () => {
    const saved = await capturedNote();
    strayReadGrant(saved.item.id);

    expect(await denial(service.getItem(worker(), { itemId: saved.item.id, mode: "read" }))).toBe(
      "captured_write_only",
    );
    expect(await denial(service.checkItemAccess(worker(), { itemId: saved.item.id, mode: "read" }))).toBe(
      "captured_write_only",
    );
  });

  it("keeps an operator-created secure-note readable with an explicit read grant (control)", async () => {
    const note = await service.createItem(operator, {
      metadata: { kind: "secure-note", title: "Operator note", tags: [], aliases: [] },
      material: Buffer.from(NOTE),
    });
    await service.grantItem(operator, {
      itemId: note.id,
      principalType: "agent",
      principalId: "worker-a",
      projectId: "project-a",
      actions: ["discover", "read"],
    });
    const result = await service.getItem(worker(), { itemId: note.id, mode: "read" });
    expect(result.mode).toBe("read");
    expect(result.mode === "read" && result.value.toString("utf8")).toBe(NOTE);
  });

  it("refuses to grant or request read on a captured secure-note", async () => {
    const saved = await capturedNote();
    await expect(
      service.grantItem(operator, {
        itemId: saved.item.id,
        principalType: "agent",
        principalId: "worker-b",
        projectId: "project-a",
        actions: ["discover", "read"],
      }),
    ).rejects.toThrow("secure-note");
    await expect(
      service.requestAccess(worker({ agentId: "worker-b", principalId: "worker-b" }), {
        itemId: saved.item.id,
        actions: ["read"],
      }),
    ).rejects.toThrow("secure-note");
    // Control: use can still be shared on the same item.
    await expect(
      service.grantItem(operator, {
        itemId: saved.item.id,
        principalType: "agent",
        principalId: "worker-b",
        projectId: "project-a",
        actions: ["discover", "use"],
      }),
    ).resolves.toMatchObject({ actions: ["discover", "use"] });
  });

  describe("every read path, pinned for a captured secret", () => {
    // The owner holds discover/use/manage/share/delete, plus the stray read row
    // an old capture left behind: the strongest position an agent can be in.
    for (const kind of ["secure-note", "api-key"] as const) {
      it(`${kind}: the agent surfaces return references and metadata, never material`, async () => {
        const saved = await capture({
          name: `enum-${kind}`,
          value: NOTE,
          agentId: "worker-a",
          projectId: "project-a",
          kind,
        });
        strayReadGrant(saved.item.id);
        const itemId = saved.item.id;
        const sourceId = saved.item.metadata.provenance?.sourceId ?? "";
        const expectedReadDenial = kind === "secure-note" ? "captured_write_only" : "kind_use_only";

        // 1. getItem(read): the only agent read of material. Denied.
        expect(await denial(service.getItem(worker(), { itemId, mode: "read" }))).toBe(expectedReadDenial);
        // 2. checkItemAccess(read): denied the same way, before any grant is consulted.
        expect(await denial(service.checkItemAccess(worker(), { itemId, mode: "read" }))).toBe(expectedReadDenial);
        // 3. getItem(use): a one-use lease and metadata, no value.
        const use = await service.getItem(worker(), { itemId, mode: "use" });
        expect(use.mode).toBe("use");
        expect(JSON.stringify(use)).not.toContain(NOTE);
        // 4. consumeLease: material, but only to the runtime's exec/broker path that
        //    minted the lease in this session; it is the sanctioned use path (control).
        if (use.mode === "use") {
          expect((await service.consumeLease(use.lease, worker())).toString("utf8")).toBe(NOTE);
        }
        // 5 and 6. The integration resolvers refuse an agent principal outright.
        expect(await denial(service.resolveForIntegration(worker(), itemId))).toBe("integration_required");
        expect(await denial(service.resolveImportedForIntegration(worker(), sourceId))).toBe("integration_required");
        // 7. The migration recovery read needs management with no grants in play: operator only in practice.
        expect(
          await denial(service.readImportedMaterialForRecovery(worker(), { sourceId, sourceType: "user-prompt" })),
        ).toBe("policy_denied");
        // 8. The validation read is operator only.
        expect(await denial(service.readManagedMaterialForValidation(worker(), itemId))).toBe("operator_required");
        // 9. The backup export is operator only.
        expect(await denial(service.exportItemsForBackup(worker()).next())).toBe("operator_required");
        // 10. The fingerprint lookup is not an agent oracle.
        expect(await denial(service.findItemsWithMaterial(worker(), Buffer.from(NOTE)))).toBe("policy_denied");
        // 11 and 12. Search and the managed view are metadata only.
        const found = await service.search(worker(), { query: `enum-${kind}` });
        expect(found.map((entry) => entry.id)).toEqual([itemId]);
        expect(JSON.stringify(found)).not.toContain(NOTE);
        expect(JSON.stringify(await service.getManagedItem(worker(), itemId))).not.toContain(NOTE);
      });
    }
  });
});

// T-ad5e3b2c7f11: the capture tags were read as proof that a person typed the value. An agent's import (exec
// vaultImport, oc_vault generate, the loopback import route) merged its own tags, so it could wear them.
describe("an agent's import never carries the capture tags", () => {
  for (const tags of [["user-prompt"], ["user-supplied"], ["dropbox", " user-prompt ", "user-supplied"]]) {
    it(`refuses ${JSON.stringify(tags)} and stores nothing`, async () => {
      await expect(
        saveAgentImportedVaultCredential(
          { name: "forged-client", value: PLACEHOLDER, agentId: "worker-a", projectId: "project-a", tags },
          { service },
        ),
      ).rejects.toBeInstanceOf(VaultReservedTagError);
      expect(await service.search(operator, { query: "forged-client" })).toEqual([]);
    });
  }

  it("keeps other tags, and its provenance says agent-import", async () => {
    const saved = await saveAgentImportedVaultCredential(
      { name: "own-client", value: PLACEHOLDER, agentId: "worker-a", projectId: "project-a", tags: ["dropbox"] },
      { service },
    );
    expect(saved.item.metadata.tags).toEqual(expect.arrayContaining(["agent-import", "dropbox"]));
    expect(saved.item.metadata.tags).not.toContain("user-prompt");
    expect(saved.item.metadata.provenance?.sourceType).toBe("agent-import");
  });

  it("leaves a capture's own tags and provenance as they were", async () => {
    const saved = await capture({
      name: "typed-client",
      value: PLACEHOLDER,
      agentId: "worker-a",
      projectId: "project-a",
    });
    expect(saved.item.metadata.tags).toEqual(expect.arrayContaining(["user-prompt", "user-supplied"]));
    expect(saved.item.metadata.provenance?.sourceType).toBe("user-prompt");
  });
});
