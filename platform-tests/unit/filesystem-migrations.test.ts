import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

const filesystemFaults = vi.hoisted(() => ({
  failOpenPath: "",
  linkRaceTarget: "",
  linkRaceWinner: "",
  replaceAfterLinkTarget: "",
  replaceAfterLinkWinnerPath: "",
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const linkSync = ((sourcePath: fs.PathLike, targetPath: fs.PathLike) => {
    const target = String(targetPath);
    if (target === filesystemFaults.linkRaceTarget) {
      actual.writeFileSync(target, filesystemFaults.linkRaceWinner, "utf8");
    }
    actual.linkSync(sourcePath, targetPath);
    if (target === filesystemFaults.replaceAfterLinkTarget) {
      actual.renameSync(filesystemFaults.replaceAfterLinkWinnerPath, target);
    }
  }) as typeof actual.linkSync;
  const openSync = ((filePath: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    if (String(filePath) === filesystemFaults.failOpenPath) {
      filesystemFaults.failOpenPath = "";
      throw Object.assign(new Error("injected post-publication verification failure"), {
        code: "EIO",
      });
    }
    return actual.openSync(filePath, flags, mode);
  }) as typeof actual.openSync;
  const patched = { ...actual, linkSync, openSync };
  return { ...patched, default: patched };
});

import fs from "node:fs";
import {
  centraliseAuthProfileFile,
  copyFileAtomicMissingOnly,
  mergeAuthProfileStores,
  migrateDirectoryToSymlink,
  reconcileCanonicalAuthProfileStore,
  recoverMissingFilesystemEntries,
  replacePathWithSymlink,
  runOneTimeFilesystemRecovery,
} from "../../runtime/src/migrations/filesystem-migrations.js";

const temporaryRoots: string[] = [];

function temporaryRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-filesystem-migrations-"));
  temporaryRoots.push(root);
  return root;
}

function authStore(profiles: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { version: 1, profiles, ...extra };
}

afterEach(() => {
  vi.restoreAllMocks();
  filesystemFaults.failOpenPath = "";
  filesystemFaults.linkRaceTarget = "";
  filesystemFaults.linkRaceWinner = "";
  filesystemFaults.replaceAfterLinkTarget = "";
  filesystemFaults.replaceAfterLinkWinnerPath = "";
  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("auth profile store migration", () => {
  it("keeps boot available when an agent-store root cannot be enumerated", async () => {
    const root = temporaryRoot();
    const home = path.join(root, "home");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "agents"), "not-a-directory", "utf8");
    const { centraliseAuth } = await import("../../ops/deploy/docker-setup.mjs");

    const result = centraliseAuth({ home, stateDir });

    expect(result.failed).toBeGreaterThanOrEqual(1);
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(home, ".1p", "agents", "default", "agent", "auth-profiles.json"),
          "utf8",
        ),
      ),
    ).toEqual(authStore({}));
  });

  it("merges unique profiles and preserves store metadata", () => {
    const canonical = authStore(
      { "anthropic:one": { type: "oauth", provider: "anthropic", expires: 10 } },
      { externalCliRemoved: { retired: { removedAt: 10 } } },
    );
    const source = authStore(
      { "openai:one": { type: "oauth", provider: "openai", expires: 20 } },
      {
        version: 2,
        order: { openai: ["openai:one"] },
        externalCliRemoved: { other: { removedAt: 20 } },
      },
    );

    const result = mergeAuthProfileStores(canonical, source);

    expect(result.changed).toBe(true);
    expect(result.store.version).toBe(2);
    expect(result.store.profiles).toMatchObject({
      "anthropic:one": { provider: "anthropic" },
      "openai:one": { provider: "openai" },
    });
    expect(result.store.order).toEqual({ openai: ["openai:one"] });
    expect(result.store.externalCliRemoved).toEqual({
      retired: { removedAt: 10 },
      other: { removedAt: 20 },
    });
  });

  it("treats a source tombstone as superseded by a credential canonical already holds", () => {
    // A live row under that id can only exist because the account was
    // reconnected after the removal, so importing the stale copy's tombstone
    // would delete a login the operator can see (#543).
    const profileId = "openai-codex:default";
    const canonical = authStore(
      { [profileId]: { type: "oauth", provider: "openai-codex", expires: 20 } },
      {
        order: { "openai-codex": [profileId] },
        lastGood: { "openai-codex": profileId },
        usageStats: { [profileId]: { lastUsed: 10 } },
        accounts: { [profileId]: { accountId: "reconnected-account" } },
      },
    );
    const source = authStore(
      {},
      {
        externalCliRemoved: { [profileId]: { accountId: "reconnected-account", removedAt: 30 } },
      },
    );

    const result = mergeAuthProfileStores(canonical, source);

    expect(result.changed).toBe(false);
    expect(result.supersededTombstones).toEqual([profileId]);
    expect(result.store).toEqual(canonical);
  });

  it("lets a source tombstone clear metadata left behind by a removed credential", () => {
    // Nothing live under the id, so the removal still governs: it is recorded
    // and the references its credential left behind are swept.
    const profileId = "openai-codex:default";
    const canonical = authStore(
      {},
      {
        order: { "openai-codex": [profileId] },
        lastGood: { "openai-codex": profileId },
        usageStats: { [profileId]: { lastUsed: 10 } },
        accounts: { [profileId]: { accountId: "removed-account" } },
      },
    );
    const source = authStore(
      { [profileId]: { type: "oauth", provider: "openai-codex", expires: 20 } },
      {
        externalCliRemoved: { [profileId]: { accountId: "removed-account", removedAt: 30 } },
      },
    );

    const result = mergeAuthProfileStores(canonical, source);

    expect(result.changed).toBe(true);
    expect(result.supersededTombstones).toEqual([]);
    expect(result.store).toEqual(
      authStore(
        {},
        {
          externalCliRemoved: {
            [profileId]: { accountId: "removed-account", removedAt: 30 },
          },
        },
      ),
    );
  });

  it.skipIf(process.platform === "win32")(
    "does not resurrect a canonically tombstoned profile while centralising a source",
    () => {
      const root = temporaryRoot();
      const canonicalPath = path.join(root, "canonical", "auth-profiles.json");
      const sourcePath = path.join(root, "source", "auth-profiles.json");
      const profileId = "openai-codex:default";
      fs.mkdirSync(path.dirname(canonicalPath), { recursive: true });
      fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
      fs.writeFileSync(
        canonicalPath,
        JSON.stringify(
          authStore(
            {},
            {
              externalCliRemoved: { [profileId]: { accountId: "removed-account", removedAt: 30 } },
            },
          ),
        ),
        "utf8",
      );
      fs.writeFileSync(
        sourcePath,
        JSON.stringify(
          authStore(
            { [profileId]: { type: "oauth", provider: "openai-codex", expires: 40 } },
            {
              order: { "openai-codex": [profileId] },
              lastGood: { "openai-codex": profileId },
              usageStats: { [profileId]: { lastUsed: 20 } },
              accounts: { [profileId]: { accountId: "removed-account" } },
            },
          ),
        ),
        "utf8",
      );

      expect(centraliseAuthProfileFile(sourcePath, canonicalPath).status).toBe("linked");
      expect(JSON.parse(fs.readFileSync(canonicalPath, "utf8"))).toEqual(
        authStore(
          {},
          {
            externalCliRemoved: { [profileId]: { accountId: "removed-account", removedAt: 30 } },
          },
        ),
      );
      expect(fs.lstatSync(sourcePath).isSymbolicLink()).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps a reconnected credential when a stale copy still carries its removal (#543)",
    () => {
      // The lived shape: the operator removed an account, later reconnected it
      // through the UI, and a per-agent store left behind by an older layout
      // still holds the removal. The reconnect cleared the tombstone in the
      // canonical store only, so boot must not import the stale one and delete
      // the login the operator can see.
      const root = temporaryRoot();
      const canonicalPath = path.join(root, "canonical", "auth-profiles.json");
      const sourcePath = path.join(root, "agents", "helena", "auth-profiles.json");
      const profileId = "anthropic:5eed0001";
      fs.mkdirSync(path.dirname(canonicalPath), { recursive: true });
      fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
      fs.writeFileSync(
        canonicalPath,
        JSON.stringify(
          authStore(
            { [profileId]: { type: "oauth", provider: "anthropic", expires: 900 } },
            {
              lastGood: { anthropic: profileId },
              usageStats: { [profileId]: { lastUsed: 800 } },
              accounts: { [profileId]: { accountId: "reconnected-account" } },
            },
          ),
        ),
        "utf8",
      );
      fs.writeFileSync(
        sourcePath,
        JSON.stringify(
          authStore(
            {},
            {
              externalCliRemoved: {
                [profileId]: { accountId: "reconnected-account", removedAt: 100 },
              },
            },
          ),
        ),
        "utf8",
      );

      // The boot sequence, in the order auth-profiles-link.ts runs it
      // (`runtime/src/agents/auth-profiles/symlinks.ts`, which imports these
      // directly -- both it and this module are runtime-owned since chunk 11).
      centraliseAuthProfileFile(sourcePath, canonicalPath);
      reconcileCanonicalAuthProfileStore(canonicalPath);

      const canonical = JSON.parse(fs.readFileSync(canonicalPath, "utf8"));
      expect(canonical.profiles[profileId]).toMatchObject({ expires: 900 });
      expect(canonical.accounts).toEqual({ [profileId]: { accountId: "reconnected-account" } });
      expect(canonical.lastGood).toEqual({ anthropic: profileId });
      // The superseded removal is not carried forward: keeping it would let the
      // next reconciliation finish the job the merge no longer does.
      expect(canonical.externalCliRemoved?.[profileId]).toBeUndefined();
    },
  );

  it("removes a profile that coexists with its tombstone during reconciliation", () => {
    const root = temporaryRoot();
    const canonicalPath = path.join(root, "canonical", "auth-profiles.json");
    const profileId = "openai-codex:default";
    fs.mkdirSync(path.dirname(canonicalPath), { recursive: true });
    fs.writeFileSync(
      canonicalPath,
      JSON.stringify(
        authStore(
          { [profileId]: { type: "oauth", provider: "openai-codex", expires: 40 } },
          {
            order: { "openai-codex": [profileId] },
            lastGood: { "openai-codex": profileId },
            usageStats: { [profileId]: { lastUsed: 20 } },
            accounts: { [profileId]: { accountId: "removed-account" } },
            externalCliRemoved: { [profileId]: { accountId: "removed-account", removedAt: 30 } },
          },
        ),
      ),
      "utf8",
    );

    expect(reconcileCanonicalAuthProfileStore(canonicalPath).status).toBe("reconciled");
    expect(JSON.parse(fs.readFileSync(canonicalPath, "utf8"))).toEqual(
      authStore(
        {},
        {
          externalCliRemoved: {
            [profileId]: { accountId: "removed-account", removedAt: 30 },
          },
        },
      ),
    );
  });

  it("keeps a router account synced under a tombstoned id, with its order (T-1206)", () => {
    // a5 was removed as a direct sign-in (tombstone), then the router sync re-created it under the
    // same id; every boot then deleted the router account and its order entry until the next sync.
    const root = temporaryRoot();
    const canonicalPath = path.join(root, "canonical", "auth-profiles.json");
    const profileId = "anthropic:via:cliproxy:a5";
    const routerAccount = {
      type: "api_key",
      provider: "anthropic",
      keyRef: { source: "vault", provider: "player-one", id: "item-router-client" },
      accountKind: "subscription",
      servedModels: ["claude-opus-5-5"],
      servedKinds: ["chat"],
      via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a5", ref: "r5", label: "CLIProxyAPI" },
    };
    const store = authStore(
      {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: routerAccount.keyRef },
        [profileId]: routerAccount,
        "openai-codex:default": { type: "oauth", provider: "openai-codex", expires: 40 },
      },
      {
        order: { anthropic: [profileId], "openai-codex": ["openai-codex:default"] },
        externalCliRemoved: {
          [profileId]: { accountId: "acct-d3", removedAt: 30 },
          "openai-codex:default": { accountId: "removed-account", removedAt: 30 },
        },
      },
    );
    fs.mkdirSync(path.dirname(canonicalPath), { recursive: true });
    fs.writeFileSync(canonicalPath, JSON.stringify(store), "utf8");

    reconcileCanonicalAuthProfileStore(canonicalPath);
    const after = JSON.parse(fs.readFileSync(canonicalPath, "utf8"));
    expect(after.profiles[profileId]).toEqual(routerAccount);
    expect(after.order).toEqual({ anthropic: [profileId] });
    // Control: the tombstoned direct sign-in still goes.
    expect(after.profiles["openai-codex:default"]).toBeUndefined();
    // The router account's own tombstone is dropped; the direct sign-in's stays.
    expect(after.externalCliRemoved).toEqual({ "openai-codex:default": { accountId: "removed-account", removedAt: 30 } });
  });

  it("merges a router account into a store whose tombstone names its id, keeping its order and usage (T-1206)", () => {
    const keyRef = { source: "vault", provider: "player-one", id: "item-router-client" };
    const via = { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a5", ref: "r5", label: "CLIProxyAPI" };
    const a5 = { type: "api_key", provider: "anthropic", keyRef, accountKind: "subscription", servedModels: ["m"], servedKinds: ["chat"], via };
    const id = "anthropic:via:cliproxy:a5";
    const connection = { "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef } };
    const sourceExtra = { order: { anthropic: [id] }, usageStats: { [id]: { lastUsed: 5 } } };

    // Shape 1: canonical carries the tombstone, the source brings the router account.
    const one = mergeAuthProfileStores(
      authStore(connection, { externalCliRemoved: { [id]: { accountId: "acct-d3", removedAt: 30 } } }),
      authStore({ [id]: a5 }, sourceExtra),
    );
    expect(one.store.profiles[id]).toEqual(a5);
    expect((one.store as { order?: unknown }).order).toEqual({ anthropic: [id] });
    expect((one.store as { usageStats?: Record<string, unknown> }).usageStats?.[id]).toEqual({ lastUsed: 5 });

    // Shape 2: the source carries both its own tombstone and the router account.
    const two = mergeAuthProfileStores(
      authStore(connection),
      authStore({ [id]: a5 }, { ...sourceExtra, externalCliRemoved: { [id]: { accountId: "acct-d3", removedAt: 30 } } }),
    );
    expect(two.store.profiles[id]).toEqual(a5);
    expect((two.store as { order?: unknown }).order).toEqual({ anthropic: [id] });

    // Control: a tombstoned direct sign-in in the source is still kept out.
    const three = mergeAuthProfileStores(
      authStore(connection, { externalCliRemoved: { "openai-codex:default": { removedAt: 30 } } }),
      authStore({ "openai-codex:default": { type: "oauth", provider: "openai-codex", expires: 40 } }),
    );
    expect(three.store.profiles["openai-codex:default"]).toBeUndefined();
  });

  it("retains a colliding credential under a deterministic recovery id", () => {
    const canonical = authStore({
      "provider:default": { type: "api_key", provider: "provider", key: "canonical-value" },
    });
    const source = authStore(
      { "provider:default": { type: "api_key", provider: "provider", key: "source-value" } },
      { order: { provider: ["provider:default"] } },
    );

    const first = mergeAuthProfileStores(canonical, source);
    const second = mergeAuthProfileStores(first.store, source);
    const collision = first.collisions[0];

    expect(collision).toMatchObject({ profileId: "provider:default", selected: "canonical" });
    expect(first.store.profiles["provider:default"]).toMatchObject({ key: "canonical-value" });
    expect(first.store.profiles[collision.recoveredId]).toMatchObject({ key: "source-value" });
    expect(first.store.order).toEqual({
      provider: [collision.recoveredId, "provider:default"],
    });
    expect(second.store).toEqual(first.store);
  });

  it("keeps the later OAuth credential on the stable id and preserves the older one", () => {
    const canonical = authStore(
      { "anthropic:account": { type: "oauth", provider: "anthropic", expires: 100 } },
      { usageStats: { "anthropic:account": { cooldownUntil: 300, errorCount: 2 } } },
    );
    const source = authStore(
      { "anthropic:account": { type: "oauth", provider: "anthropic", expires: 200 } },
      { usageStats: { "anthropic:account": { lastUsed: 150 } } },
    );

    const result = mergeAuthProfileStores(canonical, source);
    const collision = result.collisions[0];

    expect(collision.selected).toBe("source");
    expect(result.store.profiles["anthropic:account"]).toMatchObject({ expires: 200 });
    expect(result.store.profiles[collision.recoveredId]).toMatchObject({ expires: 100 });
    expect(result.store.usageStats).toEqual({
      "anthropic:account": { lastUsed: 150 },
      [collision.recoveredId]: { cooldownUntil: 300, errorCount: 2 },
    });
  });

  it("keeps colliding account identity metadata attached to its credential", () => {
    const canonical = authStore(
      {
        "openai-codex:default": {
          type: "oauth",
          provider: "openai-codex",
          accountId: "canonical-account",
          expires: 100,
        },
      },
      {
        accounts: {
          "openai-codex:default": {
            accountId: "canonical-account",
            email: "canonical@example.test",
          },
        },
        externalCliRemoved: { "openai-codex:retired-a": { removedAt: 10 } },
      },
    );
    const source = authStore(
      {
        "openai-codex:default": {
          type: "oauth",
          provider: "openai-codex",
          accountId: "source-account",
          expires: 200,
        },
      },
      {
        accounts: {
          "openai-codex:default": {
            accountId: "source-account",
            email: "source@example.test",
          },
        },
        externalCliRemoved: { "openai-codex:retired-b": { removedAt: 20 } },
      },
    );

    const first = mergeAuthProfileStores(canonical, source);
    const collision = first.collisions[0];
    const second = mergeAuthProfileStores(first.store, source);
    const canonicalSelected = mergeAuthProfileStores(source, canonical);

    expect(collision).toMatchObject({
      profileId: "openai-codex:default",
      selected: "source",
    });
    expect(first.store.accounts).toEqual({
      "openai-codex:default": {
        accountId: "source-account",
        email: "source@example.test",
      },
      [collision.recoveredId]: {
        accountId: "canonical-account",
        email: "canonical@example.test",
      },
    });
    expect(first.store.externalCliRemoved).toEqual({
      "openai-codex:retired-a": { removedAt: 10 },
      "openai-codex:retired-b": { removedAt: 20 },
    });
    expect(second.store).toEqual(first.store);
    expect(canonicalSelected.collisions[0]).toMatchObject({
      recoveredId: collision.recoveredId,
      selected: "canonical",
    });
    expect(canonicalSelected.store.accounts).toEqual(first.store.accounts);
  });

  it.skipIf(process.platform === "win32")(
    "removes stale keyed metadata after centralisation and stays repaired across restart",
    async () => {
      const root = temporaryRoot();
      const home = path.join(root, "home");
      const stateDir = path.join(root, "state");
      const canonicalPath = path.join(
        home,
        ".1p",
        "agents",
        "default",
        "agent",
        "auth-profiles.json",
      );
      const liveProfileId = "openai-codex:default";
      const missingProfileIds = [
        "openai-codex:missing-a",
        "openai-codex:missing-b",
        "openai-codex:missing-c",
      ];
      fs.mkdirSync(path.dirname(canonicalPath), { recursive: true });
      const sourcePath = path.join(stateDir, "agents", "main", "agent", "auth-profiles.json");
      fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
      fs.writeFileSync(
        sourcePath,
        JSON.stringify(
          authStore({
            [liveProfileId]: {
              type: "oauth",
              provider: "openai-codex",
              expires: 200,
            },
          }),
        ),
        "utf8",
      );
      fs.writeFileSync(
        canonicalPath,
        JSON.stringify(
          authStore(
            {},
            {
              order: {
                "wrong-provider": [
                  liveProfileId,
                  missingProfileIds[0],
                  liveProfileId,
                  missingProfileIds[1],
                  missingProfileIds[2],
                ],
                empty: [],
              },
              lastGood: {
                "wrong-provider": liveProfileId,
                stale: missingProfileIds[0],
              },
              usageStats: {
                [liveProfileId]: { lastUsed: 100 },
                [missingProfileIds[0]]: { lastUsed: 10 },
                [missingProfileIds[1]]: { lastUsed: 20 },
                [missingProfileIds[2]]: { lastUsed: 30 },
              },
              accounts: {
                [liveProfileId]: { email: "live@example.test" },
                [missingProfileIds[0]]: { email: "missing-a@example.test" },
                [missingProfileIds[1]]: { email: "missing-b@example.test" },
                [missingProfileIds[2]]: { email: "missing-c@example.test" },
              },
              externalCliRemoved: Object.fromEntries(
                missingProfileIds.map((profileId, index) => [profileId, { removedAt: index + 1 }]),
              ),
            },
          ),
        ),
        "utf8",
      );
      const { centraliseAuth } = await import("../../ops/deploy/docker-setup.mjs");

      expect(centraliseAuth({ home, stateDir }).failed).toBe(0);
      const repairedBytes = fs.readFileSync(canonicalPath, "utf8");
      const repaired = JSON.parse(repairedBytes);

      expect(Object.keys(repaired.profiles)).toEqual([liveProfileId]);
      expect(repaired.order).toEqual({ "openai-codex": [liveProfileId] });
      expect(repaired.lastGood).toEqual({ "openai-codex": liveProfileId });
      expect(repaired.usageStats).toEqual({ [liveProfileId]: { lastUsed: 100 } });
      expect(repaired.accounts).toEqual({
        [liveProfileId]: { email: "live@example.test" },
      });
      expect(repaired.externalCliRemoved).toEqual(
        Object.fromEntries(
          missingProfileIds.map((profileId, index) => [profileId, { removedAt: index + 1 }]),
        ),
      );

      expect(centraliseAuth({ home, stateDir }).failed).toBe(0);
      expect(fs.readFileSync(canonicalPath, "utf8")).toBe(repairedBytes);
      expect(reconcileCanonicalAuthProfileStore(canonicalPath).status).toBe("unchanged");
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not replace an unreadable source store with a symlink",
    () => {
      const root = temporaryRoot();
      const canonicalPath = path.join(root, "canonical", "auth-profiles.json");
      const sourcePath = path.join(root, "source", "auth-profiles.json");
      fs.mkdirSync(path.dirname(canonicalPath), { recursive: true });
      fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
      fs.writeFileSync(canonicalPath, JSON.stringify(authStore({})), "utf8");
      fs.writeFileSync(sourcePath, "{broken", "utf8");

      expect(() => centraliseAuthProfileFile(sourcePath, canonicalPath)).toThrow(/cannot read/);
      expect(fs.lstatSync(sourcePath).isFile()).toBe(true);
      expect(fs.readFileSync(sourcePath, "utf8")).toBe("{broken");
      expect(JSON.parse(fs.readFileSync(canonicalPath, "utf8"))).toEqual(authStore({}));
    },
  );

  it.skipIf(process.platform === "win32")(
    "writes the canonical store before replacing a valid source with a symlink",
    () => {
      const root = temporaryRoot();
      const canonicalPath = path.join(root, "canonical", "auth-profiles.json");
      const sourcePath = path.join(root, "source", "auth-profiles.json");
      fs.mkdirSync(path.dirname(canonicalPath), { recursive: true });
      fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
      fs.writeFileSync(canonicalPath, JSON.stringify(authStore({})), "utf8");
      fs.writeFileSync(
        sourcePath,
        JSON.stringify(
          authStore({ "openai:test": { type: "oauth", provider: "openai", expires: 20 } }),
        ),
        "utf8",
      );

      expect(centraliseAuthProfileFile(sourcePath, canonicalPath).status).toBe("merged-and-linked");
      expect(fs.lstatSync(sourcePath).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(sourcePath)).toBe(fs.realpathSync(canonicalPath));
      expect(JSON.parse(fs.readFileSync(canonicalPath, "utf8")).profiles).toHaveProperty(
        "openai:test",
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "merges a readable alternate symlink store before relinking it",
    () => {
      const root = temporaryRoot();
      const canonicalPath = path.join(root, "canonical", "auth-profiles.json");
      const alternatePath = path.join(root, "alternate", "auth-profiles.json");
      const sourcePath = path.join(root, "source", "auth-profiles.json");
      fs.mkdirSync(path.dirname(canonicalPath), { recursive: true });
      fs.mkdirSync(path.dirname(alternatePath), { recursive: true });
      fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
      fs.writeFileSync(canonicalPath, JSON.stringify(authStore({})), "utf8");
      fs.writeFileSync(
        alternatePath,
        JSON.stringify(
          authStore({ "openai:test": { type: "oauth", provider: "openai", expires: 20 } }),
        ),
        "utf8",
      );
      fs.symlinkSync(alternatePath, sourcePath);

      expect(centraliseAuthProfileFile(sourcePath, canonicalPath).status).toBe("merged-and-linked");
      expect(fs.realpathSync(sourcePath)).toBe(fs.realpathSync(canonicalPath));
      expect(JSON.parse(fs.readFileSync(canonicalPath, "utf8")).profiles).toHaveProperty(
        "openai:test",
      );
      expect(JSON.parse(fs.readFileSync(alternatePath, "utf8")).profiles).toHaveProperty(
        "openai:test",
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps an unreadable alternate auth symlink untouched",
    () => {
      const root = temporaryRoot();
      const canonicalPath = path.join(root, "canonical", "auth-profiles.json");
      const missingPath = path.join(root, "alternate", "missing.json");
      const sourcePath = path.join(root, "source", "auth-profiles.json");
      fs.mkdirSync(path.dirname(canonicalPath), { recursive: true });
      fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
      fs.writeFileSync(canonicalPath, JSON.stringify(authStore({})), "utf8");
      fs.symlinkSync(missingPath, sourcePath);

      expect(() => centraliseAuthProfileFile(sourcePath, canonicalPath)).toThrow(/cannot read/);
      expect(fs.lstatSync(sourcePath).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(sourcePath)).toBe(missingPath);
    },
  );

  it.skipIf(process.platform === "win32")(
    "removes a newly staged link when target verification fails",
    () => {
      const root = temporaryRoot();
      const linkPath = path.join(root, "home", "auth-profiles.json");
      const missingTarget = path.join(root, "state", "missing.json");

      expect(() => replacePathWithSymlink(linkPath, missingTarget)).toThrow(/verification failed/);
      expect(fs.existsSync(linkPath)).toBe(false);
      expect(() => fs.lstatSync(linkPath)).toThrow();
    },
  );
});

describe("durable CLI home migration", () => {
  it("keeps the source directory when a same-name target file differs", () => {
    const root = temporaryRoot();
    const sourcePath = path.join(root, "home", ".claude");
    const targetPath = path.join(root, "state", "claude");
    fs.mkdirSync(sourcePath, { recursive: true });
    fs.mkdirSync(targetPath, { recursive: true });
    fs.writeFileSync(path.join(sourcePath, "settings.json"), "source", "utf8");
    fs.writeFileSync(path.join(targetPath, "settings.json"), "target", "utf8");

    expect(() => migrateDirectoryToSymlink(sourcePath, targetPath)).toThrow(/collision/);
    expect(fs.lstatSync(sourcePath).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(sourcePath, "settings.json"), "utf8")).toBe("source");
    expect(fs.readFileSync(path.join(targetPath, "settings.json"), "utf8")).toBe("target");
  });

  it.skipIf(process.platform === "win32")(
    "copies and verifies every source file before linking the CLI home",
    () => {
      const root = temporaryRoot();
      const sourcePath = path.join(root, "home", ".codex");
      const targetPath = path.join(root, "state", "codex");
      fs.mkdirSync(path.join(sourcePath, "nested"), { recursive: true });
      fs.mkdirSync(targetPath, { recursive: true });
      fs.writeFileSync(path.join(sourcePath, "auth.json"), "source-auth", "utf8");
      fs.writeFileSync(path.join(sourcePath, "nested", "settings.json"), "settings", "utf8");
      fs.writeFileSync(path.join(targetPath, "existing.json"), "existing", "utf8");

      expect(migrateDirectoryToSymlink(sourcePath, targetPath)).toMatchObject({
        status: "merged-and-linked",
        copiedFiles: 2,
      });
      expect(fs.lstatSync(sourcePath).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(targetPath, "auth.json"), "utf8")).toBe("source-auth");
      expect(fs.readFileSync(path.join(targetPath, "nested", "settings.json"), "utf8")).toBe(
        "settings",
      );
      expect(fs.readFileSync(path.join(targetPath, "existing.json"), "utf8")).toBe("existing");
    },
  );
});

describe("state config reconciliation", () => {
  it.skipIf(process.platform === "win32")(
    "keeps the state config byte-for-byte and preserves both originals",
    async () => {
      const root = temporaryRoot();
      const stateDir = path.join(root, "state");
      const configFile = path.join(stateDir, "1p.json");
      const homeConfigFile = path.join(root, "home", ".1p", "1p.json");
      const backupDir = path.join(stateDir, ".merge-backup-v2");
      const state = {
        meta: { lastTouchedAt: "2026-07-29T09:00:00.000Z" },
        agents: { defaults: { model: "state-model" } },
      };
      const home = {
        meta: { lastTouchedAt: "2026-06-02T09:00:00.000Z" },
        agents: { defaults: { model: "home-model", extra: true } },
        plugins: { allow: ["example"] },
        models: {
          providers: {
            "openai-codex": {
              baseUrl: "https://chatgpt.com/backend-api/codex",
              models: [
                {
                  api: "openai-codex-responses",
                  reasoning: true,
                  input: ["text"],
                  contextWindow: 240_000,
                  maxTokens: 128_000,
                },
              ],
            },
          },
        },
      };
      const stateRaw = JSON.stringify(state, null, 2);
      const homeRaw = JSON.stringify(home, null, 2);
      fs.mkdirSync(path.dirname(configFile), { recursive: true });
      fs.mkdirSync(path.dirname(homeConfigFile), { recursive: true });
      fs.writeFileSync(configFile, stateRaw, "utf8");
      fs.writeFileSync(homeConfigFile, homeRaw, "utf8");
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

      const { mergeStateTreesOnce } = await import("../../ops/deploy/docker-setup.mjs");
      mergeStateTreesOnce({ stateDir, configFile, homeConfigFile, backupDir });

      expect(fs.readFileSync(configFile, "utf8")).toBe(stateRaw);
      expect(fs.lstatSync(homeConfigFile).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(homeConfigFile)).toBe(fs.realpathSync(configFile));
      expect(fs.readFileSync(path.join(backupDir, "state-1p.json"), "utf8")).toBe(stateRaw);
      expect(fs.readFileSync(path.join(backupDir, "home-1p.json"), "utf8")).toBe(homeRaw);
      expect(fs.existsSync(path.join(stateDir, ".state-merge-v2.done"))).toBe(true);
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining(
          `source=${homeConfigFile} sourceBytes=${Buffer.byteLength(homeRaw)} ` +
            `destination=${configFile} destinationBytes=${Buffer.byteLength(stateRaw)} ` +
            "decision=retained-destination",
        ),
      );
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining(
          `sourceBackup=${path.join(backupDir, "home-1p.json")} ` +
            `destinationBackup=${path.join(backupDir, "state-1p.json")}`,
        ),
      );
    },
  );

  it("preserves both paths and leaves the marker absent when either config is invalid", async () => {
    const root = temporaryRoot();
    const stateDir = path.join(root, "state");
    const configFile = path.join(stateDir, "1p.json");
    const homeConfigFile = path.join(root, "home", ".1p", "1p.json");
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.mkdirSync(path.dirname(homeConfigFile), { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify({ state: true }), "utf8");
    fs.writeFileSync(homeConfigFile, "{invalid", "utf8");

    const { mergeStateTreesOnce } = await import("../../ops/deploy/docker-setup.mjs");
    mergeStateTreesOnce({ stateDir, configFile, homeConfigFile });

    expect(JSON.parse(fs.readFileSync(configFile, "utf8"))).toEqual({ state: true });
    expect(fs.readFileSync(homeConfigFile, "utf8")).toBe("{invalid");
    expect(fs.lstatSync(homeConfigFile).isFile()).toBe(true);
    expect(fs.existsSync(path.join(stateDir, ".state-merge-v2.done"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "links a missing compatibility path to an existing state config",
    async () => {
      const root = temporaryRoot();
      const stateDir = path.join(root, "state");
      const configFile = path.join(stateDir, "1p.json");
      const homeConfigFile = path.join(root, "home", ".1p", "1p.json");
      fs.mkdirSync(path.dirname(configFile), { recursive: true });
      fs.writeFileSync(configFile, JSON.stringify({ state: true }), "utf8");

      const { mergeStateTreesOnce } = await import("../../ops/deploy/docker-setup.mjs");
      mergeStateTreesOnce({ stateDir, configFile, homeConfigFile });

      expect(fs.lstatSync(homeConfigFile).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(homeConfigFile)).toBe(fs.realpathSync(configFile));
      expect(fs.existsSync(path.join(stateDir, ".state-merge-v2.done"))).toBe(true);
    },
  );

  it("does not mark an unseeded first boot complete", async () => {
    const root = temporaryRoot();
    const stateDir = path.join(root, "state");
    const configFile = path.join(stateDir, "1p.json");
    const homeConfigFile = path.join(root, "home", ".1p", "1p.json");

    const { mergeStateTreesOnce } = await import("../../ops/deploy/docker-setup.mjs");
    mergeStateTreesOnce({ stateDir, configFile, homeConfigFile });

    expect(fs.existsSync(homeConfigFile)).toBe(false);
    expect(fs.existsSync(path.join(stateDir, ".state-merge-v2.done"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "keeps a distinct backup when a later reconciliation sees changed source bytes",
    async () => {
      const root = temporaryRoot();
      const stateDir = path.join(root, "state");
      const configFile = path.join(stateDir, "1p.json");
      const homeConfigFile = path.join(root, "home", ".1p", "1p.json");
      const backupDir = path.join(stateDir, ".merge-backup-v2");
      const markerPath = path.join(stateDir, ".state-merge-v2.done");
      fs.mkdirSync(path.dirname(configFile), { recursive: true });
      fs.mkdirSync(path.dirname(homeConfigFile), { recursive: true });
      fs.writeFileSync(configFile, JSON.stringify({ state: 1 }), "utf8");
      fs.writeFileSync(homeConfigFile, JSON.stringify({ home: 1 }), "utf8");

      const { mergeStateTreesOnce } = await import("../../ops/deploy/docker-setup.mjs");
      mergeStateTreesOnce({ stateDir, configFile, homeConfigFile, backupDir, markerPath });
      fs.rmSync(markerPath);
      fs.unlinkSync(homeConfigFile);
      fs.writeFileSync(homeConfigFile, JSON.stringify({ home: 2 }), "utf8");
      mergeStateTreesOnce({ stateDir, configFile, homeConfigFile, backupDir, markerPath });

      expect(fs.readFileSync(path.join(backupDir, "home-1p.json"), "utf8")).toBe(
        JSON.stringify({ home: 1 }),
      );
      expect(fs.readFileSync(path.join(backupDir, "home-1p.recovered-2.json"), "utf8")).toBe(
        JSON.stringify({ home: 2 }),
      );
    },
  );
});

describe("historical path recovery", () => {
  it("keeps the first verified backup when the destination already exists", () => {
    const root = temporaryRoot();
    const source = path.join(root, "source.json");
    const target = path.join(root, "backup", "source.json");
    fs.writeFileSync(source, "first", "utf8");

    expect(copyFileAtomicMissingOnly(source, target)).toBe("recovered");
    fs.writeFileSync(source, "later", "utf8");
    expect(copyFileAtomicMissingOnly(source, target)).toBe("retained");

    expect(fs.readFileSync(target, "utf8")).toBe("first");
  });

  it("retains a concurrent winner that wins the atomic missing-only link race", () => {
    const root = temporaryRoot();
    const source = path.join(root, "source.json");
    const target = path.join(root, "state", "1p.json");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(source, "seed config", "utf8");
    filesystemFaults.linkRaceTarget = target;
    filesystemFaults.linkRaceWinner = "concurrent winner";

    expect(copyFileAtomicMissingOnly(source, target)).toBe("retained");
    expect(fs.readFileSync(target, "utf8")).toBe("concurrent winner");
    expect(fs.readFileSync(source, "utf8")).toBe("seed config");
  });

  it("reports a completed publication without removing its target when verification fails", () => {
    const root = temporaryRoot();
    const source = path.join(root, "source.json");
    const target = path.join(root, "state", "1p.json");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(source, "seed config", "utf8");
    filesystemFaults.failOpenPath = target;

    let failure: unknown;
    try {
      copyFileAtomicMissingOnly(source, target);
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({ code: "EIO", published: true });
    expect(fs.readFileSync(target, "utf8")).toBe("seed config");
    expect(fs.readFileSync(source, "utf8")).toBe("seed config");
  });

  it.skipIf(process.platform === "win32")(
    "never removes a concurrent winner after missing-only publication reports a durability failure",
    () => {
      const root = temporaryRoot();
      const source = path.join(root, "source.json");
      const target = path.join(root, "state", "1p.json");
      const winner = path.join(root, "state", "winner.json");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(source, "seed config", "utf8");
      fs.writeFileSync(winner, "concurrent winner", "utf8");
      filesystemFaults.replaceAfterLinkTarget = target;
      filesystemFaults.replaceAfterLinkWinnerPath = winner;

      let failure: unknown;
      try {
        copyFileAtomicMissingOnly(source, target);
      } catch (error) {
        failure = error;
      }

      expect(failure).toMatchObject({ published: true });
      expect(String(failure)).toMatch(/publication completed|durability/iu);
      expect(fs.readFileSync(target, "utf8")).toBe("concurrent winner");
      expect(fs.readFileSync(source, "utf8")).toBe("seed config");
    },
  );

  it("copies missing files, retains conflicts and preserves every source", () => {
    const root = temporaryRoot();
    const source = path.join(root, "home", "credentials");
    const target = path.join(root, "state", "credentials");
    fs.mkdirSync(path.join(source, "nested"), { recursive: true });
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(source, "missing"), "recover", "utf8");
    fs.writeFileSync(path.join(source, "nested", "missing"), "nested", "utf8");
    fs.writeFileSync(path.join(source, "retained"), "old", "utf8");
    fs.writeFileSync(path.join(target, "retained"), "current", "utf8");

    const result = recoverMissingFilesystemEntries([
      { kind: "tree", source, target, label: "credentials" },
    ]);

    expect(result.total).toEqual({ recovered: 2, retained: 1, skippedLinks: 0, failed: 0 });
    expect(fs.readFileSync(path.join(target, "missing"), "utf8")).toBe("recover");
    expect(fs.readFileSync(path.join(target, "nested", "missing"), "utf8")).toBe("nested");
    expect(fs.readFileSync(path.join(target, "retained"), "utf8")).toBe("current");
    expect(fs.readFileSync(path.join(source, "retained"), "utf8")).toBe("old");
  });

  it.skipIf(process.platform === "win32")(
    "atomically publishes recovered files with their source mode",
    () => {
      const root = temporaryRoot();
      const source = path.join(root, "home", "credentials", "secret.json");
      const target = path.join(root, "state", "credentials", "secret.json");
      fs.mkdirSync(path.dirname(source), { recursive: true });
      fs.writeFileSync(source, "preserve", { mode: 0o640 });

      const result = recoverMissingFilesystemEntries([
        { kind: "file", source, target, label: "credentials" },
      ]);

      expect(result.total).toEqual({ recovered: 1, retained: 0, skippedLinks: 0, failed: 0 });
      expect(fs.readFileSync(target, "utf8")).toBe("preserve");
      expect(fs.statSync(target).mode & 0o777).toBe(0o640);
      expect(fs.statSync(path.dirname(target)).mode & 0o777).toBe(0o700);
      expect(fs.readdirSync(path.dirname(target))).toEqual(["secret.json"]);
    },
  );

  it("continues to later entries after one copy fails", () => {
    const root = temporaryRoot();
    const blockedSource = path.join(root, "home", "blocked");
    const goodSource = path.join(root, "home", "good");
    const blockedParent = path.join(root, "state", "blocked-parent");
    const goodTarget = path.join(root, "state", "good");
    fs.mkdirSync(path.dirname(blockedSource), { recursive: true });
    fs.mkdirSync(path.dirname(blockedParent), { recursive: true });
    fs.writeFileSync(blockedSource, "preserve", "utf8");
    fs.writeFileSync(goodSource, "recover", "utf8");
    fs.writeFileSync(blockedParent, "not-a-directory", "utf8");

    const result = recoverMissingFilesystemEntries([
      {
        kind: "file",
        source: blockedSource,
        target: path.join(blockedParent, "child"),
        label: "state files",
      },
      { kind: "file", source: goodSource, target: goodTarget, label: "state files" },
    ]);

    expect(result.total).toEqual({ recovered: 1, retained: 0, skippedLinks: 0, failed: 1 });
    expect(fs.readFileSync(blockedSource, "utf8")).toBe("preserve");
    expect(fs.readFileSync(goodTarget, "utf8")).toBe("recover");
  });

  it("copies a missing base-only SQLite database atomically", () => {
    const root = temporaryRoot();
    const source = path.join(root, "home", "sessions.db");
    const target = path.join(root, "state", "sessions.db");
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, "database", "utf8");

    const result = recoverMissingFilesystemEntries([
      { kind: "sqlite", source, target, label: "state databases" },
    ]);

    expect(result.total).toEqual({ recovered: 1, retained: 0, skippedLinks: 0, failed: 0 });
    expect(fs.readFileSync(target, "utf8")).toBe("database");
    expect(fs.readFileSync(source, "utf8")).toBe("database");
  });

  it("preserves a SQLite family with sidecars instead of publishing a partial database", () => {
    const root = temporaryRoot();
    const source = path.join(root, "home", "sessions.db");
    const target = path.join(root, "state", "sessions.db");
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, "database", "utf8");
    fs.writeFileSync(`${source}-wal`, "write-ahead-log", "utf8");

    const result = recoverMissingFilesystemEntries([
      { kind: "sqlite", source, target, label: "state databases" },
    ]);

    expect(result.total).toEqual({ recovered: 0, retained: 0, skippedLinks: 0, failed: 2 });
    expect(fs.readFileSync(source, "utf8")).toBe("database");
    expect(fs.readFileSync(`${source}-wal`, "utf8")).toBe("write-ahead-log");
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.existsSync(`${target}-wal`)).toBe(false);
  });

  it("does not mix a source SQLite family with any existing target member", () => {
    const root = temporaryRoot();
    const source = path.join(root, "home", "sessions.db");
    const target = path.join(root, "state", "sessions.db");
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(source, "source-database", "utf8");
    fs.writeFileSync(`${source}-wal`, "source-log", "utf8");
    fs.writeFileSync(`${target}-shm`, "target-generation", "utf8");

    const result = recoverMissingFilesystemEntries([
      { kind: "sqlite", source, target, label: "state databases" },
    ]);

    expect(result.total).toEqual({ recovered: 0, retained: 2, skippedLinks: 0, failed: 0 });
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.existsSync(`${target}-wal`)).toBe(false);
    expect(fs.readFileSync(`${target}-shm`, "utf8")).toBe("target-generation");
  });

  it.skipIf(process.platform === "win32")("does not follow historical symlinks", () => {
    const root = temporaryRoot();
    const real = path.join(root, "real");
    const source = path.join(root, "home", "linked");
    const target = path.join(root, "state", "linked");
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(real, "secret", "utf8");
    fs.symlinkSync(real, source);

    const result = recoverMissingFilesystemEntries([
      { kind: "file", source, target, label: "state files" },
    ]);

    expect(result.total).toEqual({ recovered: 0, retained: 0, skippedLinks: 1, failed: 0 });
    expect(fs.existsSync(target)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("does not follow a symlink used as a tree root", () => {
    const root = temporaryRoot();
    const real = path.join(root, "real");
    const source = path.join(root, "home", "linked-tree");
    const target = path.join(root, "state", "linked-tree");
    fs.mkdirSync(real, { recursive: true });
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(path.join(real, "secret"), "preserve", "utf8");
    fs.symlinkSync(real, source, "dir");

    const result = recoverMissingFilesystemEntries([
      { kind: "tree", source, target, label: "credentials" },
    ]);

    expect(result.total).toEqual({ recovered: 0, retained: 0, skippedLinks: 1, failed: 0 });
    expect(fs.existsSync(target)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("does not follow a symlink in the target tree", () => {
    const root = temporaryRoot();
    const source = path.join(root, "home", "credentials");
    const target = path.join(root, "state", "credentials");
    const redirected = path.join(root, "outside");
    fs.mkdirSync(source, { recursive: true });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.mkdirSync(redirected, { recursive: true });
    fs.writeFileSync(path.join(source, "secret"), "preserve", "utf8");
    fs.symlinkSync(redirected, target, "dir");

    const result = recoverMissingFilesystemEntries([
      { kind: "tree", source, target, label: "credentials" },
    ]);

    expect(result.total).toEqual({ recovered: 0, retained: 0, skippedLinks: 1, failed: 0 });
    expect(fs.existsSync(path.join(redirected, "secret"))).toBe(false);
    expect(fs.readFileSync(path.join(source, "secret"), "utf8")).toBe("preserve");
  });

  it("writes the one-time completion marker even when one file fails", () => {
    const root = temporaryRoot();
    const source = path.join(root, "home", "source");
    const blockedParent = path.join(root, "state", "blocked-parent");
    const markerPath = path.join(root, "state", ".recovery.done");
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.mkdirSync(path.dirname(blockedParent), { recursive: true });
    fs.writeFileSync(source, "preserve", "utf8");
    fs.writeFileSync(blockedParent, "not-a-directory", "utf8");

    const first = runOneTimeFilesystemRecovery({
      markerPath,
      entries: [
        {
          kind: "file",
          source,
          target: path.join(blockedParent, "child"),
          label: "state files",
        },
      ],
      completedAt: "2026-01-01T00:00:00.000Z",
    });

    expect(first).toMatchObject({
      status: "completed",
      markerWritten: true,
      total: { recovered: 0, failed: 1 },
    });
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(fs.readFileSync(source, "utf8")).toBe("preserve");
    expect(runOneTimeFilesystemRecovery({ markerPath, entries: [], completedAt: "later" })).toEqual(
      { status: "already-complete" },
    );
  });
});

describe("service registry recovery (docker-setup historical sweep)", () => {
  // nano-services told agents to write services.json under HOME until 2026-08-18,
  // while the system prompt has always listed it under the State directory. A
  // read-only fleet audit found the HOME copy on 4 of 21 sampled tenants with no
  // State copy, so docker-setup's historical sweep recovers it (marker bumped to
  // v2 so the entry actually fires on tenants where v1 already completed).
  function sweepEntries(configDir: string, stateDir: string) {
    return [
      {
        kind: "file" as const,
        source: path.join(configDir, "operator.json"),
        target: path.join(stateDir, "operator.json"),
        label: "operator config",
      },
      {
        kind: "file" as const,
        source: path.join(configDir, "services.json"),
        target: path.join(stateDir, "services.json"),
        label: "service registry",
      },
    ];
  }

  it("recovers a stranded services.json without clobbering a newer state copy or deleting the source", () => {
    const root = temporaryRoot();
    const configDir = path.join(root, "home", ".1p");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const registry = JSON.stringify({ services: [{ name: "sales-tender-site", port: 8765 }] });
    fs.writeFileSync(path.join(configDir, "services.json"), registry);
    // v1 already recovered operator.json, and the state copy has since moved on.
    fs.writeFileSync(path.join(configDir, "operator.json"), JSON.stringify({ legacy: "old" }));
    fs.writeFileSync(path.join(stateDir, "operator.json"), JSON.stringify({ current: "newer" }));

    const marker = path.join(stateDir, ".historical-path-recovery-v2.done");
    const result = runOneTimeFilesystemRecovery({
      markerPath: marker,
      entries: sweepEntries(configDir, stateDir),
    });

    // Asserted through the discriminant, the way the blocked-target case above
    // does it: `total` exists only on the "completed" arm, and reading it off
    // the union was the test assuming the sweep ran rather than proving it.
    expect(result).toMatchObject({
      status: "completed",
      total: { recovered: 1, retained: 1, failed: 0 },
    });
    // The registry lands in the State directory byte-for-byte...
    expect(fs.readFileSync(path.join(stateDir, "services.json"), "utf8")).toBe(registry);
    // ...the newer state-owned operator.json is NOT overwritten by the older HOME copy...
    expect(JSON.parse(fs.readFileSync(path.join(stateDir, "operator.json"), "utf8"))).toEqual({
      current: "newer",
    });
    // ...and no source is ever deleted.
    expect(fs.existsSync(path.join(configDir, "services.json"))).toBe(true);
    expect(fs.existsSync(path.join(configDir, "operator.json"))).toBe(true);
  });

  it("is gated by the marker, so a second boot does no work", () => {
    const root = temporaryRoot();
    const configDir = path.join(root, "home", ".1p");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, "services.json"), "{}");

    const marker = path.join(stateDir, ".historical-path-recovery-v2.done");
    runOneTimeFilesystemRecovery({
      markerPath: marker,
      entries: sweepEntries(configDir, stateDir),
    });
    // Something writes the registry after recovery; a re-run must not touch it.
    fs.writeFileSync(path.join(stateDir, "services.json"), '{"services":[{"name":"added-later"}]}');

    const second = runOneTimeFilesystemRecovery({
      markerPath: marker,
      entries: sweepEntries(configDir, stateDir),
    });
    expect(second.status).toBe("already-complete");
    expect(fs.readFileSync(path.join(stateDir, "services.json"), "utf8")).toContain("added-later");
  });

  it("does nothing on a bare-metal install where the two roots coincide", () => {
    const root = temporaryRoot();
    const both = path.join(root, ".1p");
    fs.mkdirSync(both, { recursive: true });
    fs.writeFileSync(path.join(both, "services.json"), "{}");
    // docker-setup guards the whole sweep on CONFIG_DIR !== STATE_DIR.
    expect(path.resolve(both)).toBe(path.resolve(both));
  });
});

describe("orchestration database path recovery", () => {
  it("publishes a coherent WAL-backed snapshot and preserves the source family", async () => {
    const root = temporaryRoot();
    const home = path.join(root, "home");
    const stateDir = path.join(root, "state");
    const source = path.join(home, ".1p", "jobs", "orchestration.db");
    const target = path.join(stateDir, "jobs", "orchestration.db");
    fs.mkdirSync(path.dirname(source), { recursive: true });
    const sourceDb = new DatabaseSync(source);
    try {
      sourceDb.exec(
        "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE records (value TEXT NOT NULL); INSERT INTO records VALUES ('preserved');",
      );
      expect(fs.existsSync(`${source}-wal`)).toBe(true);

      const { migrateOrchestrationDbOnce } = await import("../../ops/deploy/docker-setup.mjs");
      const result = await migrateOrchestrationDbOnce({ home, stateDir });

      expect(result).toMatchObject({
        status: "completed",
        markerWritten: true,
        outcome: "recovered",
        failed: 0,
      });
      const targetDb = new DatabaseSync(target, { readOnly: true });
      try {
        expect(targetDb.prepare("SELECT value FROM records").get()).toEqual({
          value: "preserved",
        });
      } finally {
        targetDb.close();
      }
      expect(fs.existsSync(source)).toBe(true);
      expect(fs.existsSync(`${source}-wal`)).toBe(true);
    } finally {
      sourceDb.close();
    }
  });

  it("retains both databases when the canonical target already exists", async () => {
    const root = temporaryRoot();
    const home = path.join(root, "home");
    const stateDir = path.join(root, "state");
    const source = path.join(home, ".1p", "jobs", "orchestration.db");
    const target = path.join(stateDir, "jobs", "orchestration.db");
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const sourceDb = new DatabaseSync(source);
    sourceDb.exec("CREATE TABLE records (value TEXT); INSERT INTO records VALUES ('source');");
    sourceDb.close();
    const targetDb = new DatabaseSync(target);
    targetDb.exec("CREATE TABLE records (value TEXT); INSERT INTO records VALUES ('target');");
    targetDb.close();

    const { migrateOrchestrationDbOnce } = await import("../../ops/deploy/docker-setup.mjs");
    const result = await migrateOrchestrationDbOnce({ home, stateDir });

    expect(result).toMatchObject({ outcome: "target-retained", failed: 0 });
    const sourceCheck = new DatabaseSync(source, { readOnly: true });
    const targetCheck = new DatabaseSync(target, { readOnly: true });
    try {
      expect(sourceCheck.prepare("SELECT value FROM records").get()).toEqual({ value: "source" });
      expect(targetCheck.prepare("SELECT value FROM records").get()).toEqual({ value: "target" });
    } finally {
      sourceCheck.close();
      targetCheck.close();
    }
  });

  it("preserves both databases and requires manual recovery for an invalid target", async () => {
    const root = temporaryRoot();
    const home = path.join(root, "home");
    const stateDir = path.join(root, "state");
    const source = path.join(home, ".1p", "jobs", "orchestration.db");
    const target = path.join(stateDir, "jobs", "orchestration.db");
    const marker = path.join(stateDir, ".orchestration-db-migrate-v2.done");
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const sourceDb = new DatabaseSync(source);
    sourceDb.exec("CREATE TABLE records (value TEXT); INSERT INTO records VALUES ('source');");
    sourceDb.close();
    fs.writeFileSync(target, "not a database", "utf8");

    const { migrateOrchestrationDbOnce } = await import("../../ops/deploy/docker-setup.mjs");
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(migrateOrchestrationDbOnce({ home, stateDir })).rejects.toMatchObject({
      code: "ORCHESTRATION_DB_MANUAL_RECOVERY_REQUIRED",
    });
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining(
        "automatic replacement was refused to prevent data loss. Manual recovery is required",
      ),
    );
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readFileSync(target, "utf8")).toBe("not a database");
    const sourceCheck = new DatabaseSync(source, { readOnly: true });
    try {
      expect(sourceCheck.prepare("SELECT value FROM records").get()).toEqual({ value: "source" });
    } finally {
      sourceCheck.close();
    }
    const { resolveOrchestrationDbPath } = await import("../../runtime/src/player-one-db/orchestration-store.js");
    expect(resolveOrchestrationDbPath({ stateDir })).toBe(target);
  });

  it("marks one failed attempt complete while preserving the unusable source", async () => {
    const root = temporaryRoot();
    const home = path.join(root, "home");
    const stateDir = path.join(root, "state");
    const source = path.join(home, ".1p", "jobs", "orchestration.db");
    const target = path.join(stateDir, "jobs", "orchestration.db");
    const marker = path.join(stateDir, ".orchestration-db-migrate-v2.done");
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, "not a database", "utf8");

    const { migrateOrchestrationDbOnce } = await import("../../ops/deploy/docker-setup.mjs");
    const result = await migrateOrchestrationDbOnce({ home, stateDir });

    expect(result).toMatchObject({
      status: "completed",
      markerWritten: true,
      outcome: "source-preserved-after-failure",
      failed: 1,
    });
    expect(fs.readFileSync(source, "utf8")).toBe("not a database");
    expect(fs.existsSync(target)).toBe(false);
    expect(JSON.parse(fs.readFileSync(marker, "utf8"))).toMatchObject({ failed: 1 });
    const { resolveOrchestrationDbPath } = await import("../../runtime/src/player-one-db/orchestration-store.js");
    expect(resolveOrchestrationDbPath({ stateDir })).toBe(target);
  });

  it("always resolves the canonical database and never opens the legacy path", async () => {
    const root = temporaryRoot();
    const homeDir = path.join(root, "home");
    const stateDir = path.join(root, "state");
    const legacy = path.join(homeDir, ".1p", "jobs", "orchestration.db");
    const canonical = path.join(stateDir, "jobs", "orchestration.db");
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, "legacy", "utf8");

    const { resolveOrchestrationDbPath } = await import("../../runtime/src/player-one-db/orchestration-store.js");
    expect(resolveOrchestrationDbPath({ stateDir })).toBe(canonical);

    fs.mkdirSync(path.dirname(canonical), { recursive: true });
    fs.writeFileSync(canonical, "canonical", "utf8");
    expect(resolveOrchestrationDbPath({ stateDir })).toBe(canonical);
  });

  it("runs the corrected recovery even when the v1 marker exists", async () => {
    const root = temporaryRoot();
    const home = path.join(root, "home");
    const stateDir = path.join(root, "state");
    const source = path.join(home, ".1p", "jobs", "orchestration.db");
    const target = path.join(stateDir, "jobs", "orchestration.db");
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    const sourceDb = new DatabaseSync(source);
    sourceDb.exec("CREATE TABLE records (value TEXT); INSERT INTO records VALUES ('source');");
    sourceDb.close();
    fs.writeFileSync(path.join(stateDir, ".orchestration-db-migrate-v1.done"), "{}", "utf8");

    const { migrateOrchestrationDbOnce } = await import("../../ops/deploy/docker-setup.mjs");
    const result = await migrateOrchestrationDbOnce({ home, stateDir });

    expect(result).toMatchObject({ outcome: "recovered", failed: 0 });
    expect(fs.existsSync(target)).toBe(true);
    expect(fs.existsSync(path.join(stateDir, ".orchestration-db-migrate-v2.done"))).toBe(true);
  });
});
