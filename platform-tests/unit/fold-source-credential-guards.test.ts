import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  deleteFoldSourceCredential,
  foldSourceIntegrationId,
  hasFoldSourceCredential,
  linkFoldSourceCredential,
  listFoldSourceCredentialIds,
  readFoldSourceCredential,
  resetFoldSourceCredentialStoreForTests,
  revokeFoldSourceCredentialGrant,
  setFoldSourceCredential,
  withFoldSourceCredential,
} from "../../runtime/src/knowledge/fold-source-credentials.js";
import { StaticVaultKeyProvider } from "../../runtime/src/vault/key-provider.js";
import {
  closeVaultRuntimeForTests,
  getVaultService,
  setVaultRuntimeOptionsForTests,
} from "../../runtime/src/vault/runtime.js";

/**
 * The guards around Fold source credentials, pinned before the module moves.
 *
 * `fold-source-credentials.ts` is the only writer of vault grants for a Fold
 * source, and every rule in it is a boundary: which ids are addressable, which
 * writer may create a legacy item, which principal a grant names, and what a
 * caller is handed when there is no credential at all. Each of those fails in
 * the quiet direction -- a widened principal grants an unrelated source access
 * to a key, a revoke that misses leaves access behind after an operator has
 * been told it was removed, and a lookup that answers "" where it should answer
 * a token produces an unauthenticated request rather than an error.
 *
 * The neighbouring `fold-source-credentials.test.ts` covers the link and
 * legacy-import paths; this file covers what it does not, and every refusal is
 * pinned beside the neighbouring call that must still succeed.
 */

const PROJECT_ID = "cdb9f4d5-2222-4222-8222-222222222222";

function operatorContext(projectId = PROJECT_ID) {
  return {
    principalType: "operator" as const,
    principalId: "fold-source-guard-test",
    projectId,
    operator: true,
    consumer: "fold-source-guard-test",
    purpose: "test the Fold source credential guards",
  };
}

let stateDir: string;
let previousVaultProfile: string | undefined;
let previousStateDir: string | undefined;

beforeEach(async () => {
  previousVaultProfile = process.env.PLAYER_ONE_VAULT_INSTALLATION_PROFILE;
  process.env.PLAYER_ONE_VAULT_INSTALLATION_PROFILE = "vault-native";
  stateDir = await mkdtemp(path.join(os.tmpdir(), "player-one-fold-source-guards-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  resetFoldSourceCredentialStoreForTests();
  setVaultRuntimeOptionsForTests({
    dbPath: path.join(stateDir, "vault.db"),
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "fold-guard-test",
      keys: { "fold-guard-test": Buffer.alloc(32, 23) },
      protection: "memory",
    }),
  });
});

afterEach(async () => {
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  if (previousVaultProfile === undefined) delete process.env.PLAYER_ONE_VAULT_INSTALLATION_PROFILE;
  else process.env.PLAYER_ONE_VAULT_INSTALLATION_PROFILE = previousVaultProfile;
  resetFoldSourceCredentialStoreForTests();
  closeVaultRuntimeForTests();
  await rm(stateDir, { recursive: true, force: true });
});

/** A captured vault item and the ref that addresses it, as the browser capture leaves them. */
async function capture(secret: string, projectId = PROJECT_ID) {
  const service = await getVaultService();
  const material = Buffer.from(secret, "utf8");
  const item = await service.createItem(operatorContext(projectId), {
    metadata: { kind: "api-key", title: `Captured ${secret}`, tags: ["fold"], aliases: [] },
    material,
  });
  material.fill(0);
  return { item, ref: { source: "vault" as const, provider: "player-one" as const, id: item.id } };
}

async function integrationGrantPrincipals(itemId: string): Promise<string[]> {
  const service = await getVaultService();
  return (await service.listItemGrants(operatorContext(), itemId))
    .filter((grant) => grant.principalType === "integration")
    .map((grant) => grant.principalId ?? "");
}

describe("the source id is validated at every entry point", () => {
  it("refuses an empty, over-long or NUL-bearing id", async () => {
    const { ref } = await capture("secret-for-validation");
    for (const [label, sourceId] of [
      ["empty", ""],
      ["whitespace", "   "],
      ["over 256 characters", "x".repeat(257)],
      ["embedded NUL", "manual-fold:a\0b"],
    ] as const) {
      await expect(hasFoldSourceCredential(sourceId), label).rejects.toThrow(
        "invalid_fold_source_id",
      );
      await expect(
        linkFoldSourceCredential(sourceId, ref, PROJECT_ID),
        label,
      ).rejects.toThrow("invalid_fold_source_id");
      await expect(deleteFoldSourceCredential(sourceId), label).rejects.toThrow(
        "invalid_fold_source_id",
      );
    }
    // The control: an id one character shorter than the ceiling is accepted, so
    // the refusals above are the guard rather than a broken store.
    expect(await hasFoldSourceCredential("x".repeat(256))).toBe(false);
  });

  it("trims the id before using it, so two spellings address one credential", async () => {
    const { ref } = await capture("secret-for-trimming");

    await linkFoldSourceCredential("  manual-fold:trim  ", ref, PROJECT_ID);

    expect(await integrationGrantPrincipals(ref.id)).toEqual([
      foldSourceIntegrationId("manual-fold:trim"),
    ]);
  });
});

describe("the grant principal", () => {
  it("names the source and nothing wider", () => {
    // This string IS the access boundary: every grant, every resolve context
    // and every revoke filter is keyed on it, so a change in shape silently
    // widens or breaks access for every source at once.
    expect(foldSourceIntegrationId("manual-fold:one")).toBe("fold-source:manual-fold:one");
    expect(foldSourceIntegrationId("endpoint:abc")).toBe("fold-source:endpoint:abc");
    expect(foldSourceIntegrationId("manual-fold:one")).not.toBe(
      foldSourceIntegrationId("manual-fold:two"),
    );
  });
});

describe("the legacy credential writer", () => {
  it("is restricted to endpoint credentials, which is what stops a source writing plaintext", async () => {
    // Custom sources must link a captured VaultRef. If this writer were open to
    // them, a tool could hand a raw API key straight into the vault as a
    // legacy-exposed item and bypass the capture path entirely.
    await expect(
      setFoldSourceCredential("manual-fold:one", "raw-secret"),
    ).rejects.toThrow("legacy_fold_credential_writer_restricted");
    expect(await hasFoldSourceCredential("manual-fold:one")).toBe(false);

    // The control: the endpoint migration's own id is still allowed to write.
    await setFoldSourceCredential("endpoint:abc:process-env:FOLD_TOKEN", "endpoint-secret");
    expect(await hasFoldSourceCredential("endpoint:abc:process-env:FOLD_TOKEN")).toBe(true);
    expect(await readFoldSourceCredential("endpoint:abc:process-env:FOLD_TOKEN")).toBe(
      "endpoint-secret",
    );
  });

  it("refuses a blank key rather than storing an empty credential", async () => {
    await expect(
      setFoldSourceCredential("endpoint:abc:process-env:FOLD_TOKEN", "   "),
    ).rejects.toThrow("fold_source_api_key_required");
    expect(await hasFoldSourceCredential("endpoint:abc:process-env:FOLD_TOKEN")).toBe(false);
  });
});

describe("presence lookups", () => {
  it("reports presence per source and answers null for an unknown one", async () => {
    expect(await hasFoldSourceCredential("endpoint:one")).toBe(false);
    expect(await readFoldSourceCredential("endpoint:one")).toBeNull();

    await setFoldSourceCredential("endpoint:one", "one-secret");

    expect(await hasFoldSourceCredential("endpoint:one")).toBe(true);
    expect(await hasFoldSourceCredential("endpoint:two")).toBe(false);
  });

  it("returns only the ids that are actually present, and short-circuits an empty request", async () => {
    await setFoldSourceCredential("endpoint:one", "one-secret");
    await setFoldSourceCredential("endpoint:three", "three-secret");

    const found = await listFoldSourceCredentialIds([
      "endpoint:one",
      "endpoint:two",
      "endpoint:three",
    ]);

    expect([...found].toSorted()).toEqual(["endpoint:one", "endpoint:three"]);
    expect([...(await listFoldSourceCredentialIds([]))]).toEqual([]);
  });
});

describe("withFoldSourceCredential", () => {
  it("hands the caller an empty string when the source has no credential at all", async () => {
    // Not undefined and not a throw: the caller builds a Fold client with an
    // empty token, and the endpoint refuses it. Pinned as it stands, because
    // the alternative shapes would change the failure a user sees.
    const seen = await withFoldSourceCredential(
      "manual-fold:none",
      undefined,
      PROJECT_ID,
      (credential) => credential,
    );

    expect(seen).toBe("");
  });

  it("prefers the linked ref over a legacy item recorded for the same source", async () => {
    await setFoldSourceCredential("endpoint:mixed", "legacy-secret");
    const { ref } = await capture("captured-secret");
    await linkFoldSourceCredential("endpoint:mixed", ref, PROJECT_ID);

    await expect(
      withFoldSourceCredential("endpoint:mixed", ref, PROJECT_ID, (credential) => credential),
    ).resolves.toBe("captured-secret");
    // Without a ref the legacy item is the fallback, so both paths are live.
    await expect(
      withFoldSourceCredential("endpoint:mixed", undefined, PROJECT_ID, (c) => c),
    ).resolves.toBe("legacy-secret");
  });

  it("propagates what the callback returns, including from an async callback", async () => {
    await setFoldSourceCredential("endpoint:async", "async-secret");

    await expect(
      withFoldSourceCredential("endpoint:async", undefined, PROJECT_ID, async (credential) => ({
        length: credential.length,
      })),
    ).resolves.toEqual({ length: "async-secret".length });
  });
});

describe("linking and revoking", () => {
  it("creates the grant once and reports the second link as already granted", async () => {
    const { ref } = await capture("idempotent-secret");

    const first = await linkFoldSourceCredential("manual-fold:idem", ref, PROJECT_ID);
    const second = await linkFoldSourceCredential("manual-fold:idem", ref, PROJECT_ID);

    expect(first.grantCreated).toBe(true);
    expect(second.grantCreated).toBe(false);
    // One grant, not two: a duplicate would survive a single revoke.
    expect(await integrationGrantPrincipals(ref.id)).toEqual([
      foldSourceIntegrationId("manual-fold:idem"),
    ]);
  });

  it("revokes only this source's access when two sources share one captured key", async () => {
    const { ref } = await capture("shared-secret");
    await linkFoldSourceCredential("manual-fold:alpha", ref, PROJECT_ID);
    await linkFoldSourceCredential("manual-fold:beta", ref, PROJECT_ID);

    expect(await revokeFoldSourceCredentialGrant("manual-fold:alpha", ref)).toBe(true);

    expect(await integrationGrantPrincipals(ref.id)).toEqual([
      foldSourceIntegrationId("manual-fold:beta"),
    ]);
    // The still-linked source can still read it, which is the half a
    // too-broad revoke would break silently.
    await expect(
      withFoldSourceCredential("manual-fold:beta", ref, PROJECT_ID, (c) => c),
    ).resolves.toBe("shared-secret");
  });

  it("reports nothing revoked when the source never had access", async () => {
    const { ref } = await capture("untouched-secret");
    await linkFoldSourceCredential("manual-fold:alpha", ref, PROJECT_ID);

    expect(await revokeFoldSourceCredentialGrant("manual-fold:never", ref)).toBe(false);
    expect(await integrationGrantPrincipals(ref.id)).toEqual([
      foldSourceIntegrationId("manual-fold:alpha"),
    ]);
  });
});

describe("deletion", () => {
  it("deletes a legacy item once and answers false for anything it did not delete", async () => {
    expect(await deleteFoldSourceCredential("endpoint:absent")).toBe(false);

    await setFoldSourceCredential("endpoint:present", "present-secret");

    expect(await deleteFoldSourceCredential("endpoint:present")).toBe(true);
    expect(await deleteFoldSourceCredential("endpoint:present")).toBe(false);
    expect(await hasFoldSourceCredential("endpoint:present")).toBe(false);
  });

  it("serialises concurrent mutations rather than racing the vault", async () => {
    // Writes go through one queue. Fired together without it, the last write
    // and the delete would interleave and the surviving state would depend on
    // scheduling.
    await Promise.all([
      setFoldSourceCredential("endpoint:race", "first"),
      setFoldSourceCredential("endpoint:race", "second"),
      setFoldSourceCredential("endpoint:race", "third"),
    ]);

    expect(await hasFoldSourceCredential("endpoint:race")).toBe(true);
    expect(["first", "second", "third"]).toContain(
      await readFoldSourceCredential("endpoint:race"),
    );
    // One item, whatever the ordering: three racing writers must not leave
    // three vault entries behind for one source.
    const service = await getVaultService();
    const items = await service.listItems(operatorContext());
    expect(items).toHaveLength(1);
  });
});
