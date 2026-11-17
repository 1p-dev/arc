import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  liveHarnessKeyFiles,
  readHarnessKeyFileEnvironment,
  resetHarnessKeyFilesForTests,
} from "./harness-key-file-registry.js";
import { writeFakeKeyLauncher, type FakeKeyLauncherMode } from "./harness-key-file.test-launcher.js";
import {
  ensureHarnessKeyFiles,
  releaseHarnessKeyFiles,
  revalidateHarnessKeyFiles,
  stopHarnessKeyFileRevalidationForTests,
} from "./harness-key-files.js";
import type { HarnessKeyRef } from "./harness-key-refs.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { VaultService, type VaultOpenedUseSession } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext } from "./types.js";

/**
 * A harness session's key files, up to the launcher: the first turn writes one
 * file for each key still granted, later turns find the same files, and they go
 * when the session's runtime is let go, a stop or a halt, or the operator
 * withdraws the key. The launcher is a stand-in with the real one's contract.
 */

const MATERIAL = "session-file-test-material";
const SESSION = "agent:claude:acp:one";

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "operator-ui",
  projectId: "project-a",
  consumer: "vault-ui",
  purpose: "operator vault management",
  operator: true,
};

describe("a harness session's key files", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;
  let itemIds: string[];
  let registered: VaultOpenedUseSession[];
  let revoked: string[];
  let keys: HarnessKeyRef[];
  let project: string;
  let launcher: string;
  let previousTmpdir: string | undefined;

  const broker = {
    register: async (opened: VaultOpenedUseSession) => {
      registered.push(opened);
    },
    revoke: async (_scope: "session" | "binding" | "item", id: string) => {
      revoked.push(id);
      return 1;
    },
  };
  const deps = (overrides: Record<string, unknown> = {}) => ({
    getService: async () => service,
    broker,
    readKeys: () => keys,
    projectOf: () => project,
    runtimeIdentity: () => "uid:22001",
    launcher,
    readyTimeoutMs: 1_500,
    revalidateEveryMs: 0,
    ...overrides,
  });
  const input = { sessionKey: SESSION, harness: "claude", workdir: "/work/site/.worktrees/docs" };
  const useLauncher = (mode: FakeKeyLauncherMode) => {
    launcher = writeFakeKeyLauncher(root, { material: MATERIAL, mode });
  };
  const grant = (itemId: string, principalId = "claude", projectId = "project-a") =>
    service.grantItem(operator, {
      itemId,
      principalType: "harness",
      principalId,
      projectId,
      actions: ["discover", "use"],
    });
  const exists = (file: string | undefined) => Boolean(file && fs.existsSync(file));
  const gone = async (file: string | undefined) => {
    await vi.waitFor(() => expect(exists(file)).toBe(false), { timeout: 3_000 });
  };

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-key-files-"));
    // The launcher makes its directories under $TMPDIR: this test's own, so nothing else's is touched.
    previousTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = root;
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 3) },
        protection: "memory",
      }),
    });
    service = new VaultService({ store });
    await service.initialize();
    itemIds = [];
    for (const title of ["Deploy token", "Docs token"]) {
      itemIds.push(
        (
          await service.createItem(operator, {
            metadata: { kind: "api-key", title, tags: [], aliases: [] },
            material: Buffer.from(MATERIAL),
          })
        ).id,
      );
    }
    keys = [
      { itemId: itemIds[0], env: "P1_KEY_FILE_DEPLOY_TOKEN", label: "Deploy token" },
      { itemId: itemIds[1], env: "P1_KEY_FILE_DOCS_TOKEN", label: "Docs token" },
    ];
    project = "project-a";
    registered = [];
    revoked = [];
    useLauncher("normal");
    resetHarnessKeyFilesForTests();
  });

  afterEach(async () => {
    stopHarnessKeyFileRevalidationForTests();
    vi.restoreAllMocks();
    await releaseHarnessKeyFiles(SESSION);
    resetHarnessKeyFilesForTests();
    if (previousTmpdir === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = previousTmpdir;
    }
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("writes a file for each key still granted, owner-only, and names it by variable, never by value", async () => {
    await grant(itemIds[0]);
    await grant(itemIds[1]);

    const files = await ensureHarnessKeyFiles(input, deps());

    expect(Object.keys(files?.environment ?? {}).toSorted()).toEqual([
      "P1_KEY_FILE_DEPLOY_TOKEN",
      "P1_KEY_FILE_DOCS_TOKEN",
    ]);
    for (const file of Object.values(files?.environment ?? {})) {
      expect(path.basename(path.dirname(file))).toMatch(/^\.player-one-vault-materials-\d+-\d+$/u);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.readFileSync(file, "utf8")).toBe(MATERIAL);
    }
    expect(files?.notice).toBeUndefined();
    expect(JSON.stringify(files)).not.toContain(MATERIAL);
    // The plugin reads the same variables for every process it starts for the session.
    expect(readHarnessKeyFileEnvironment(SESSION)).toEqual(files?.environment);
  });

  it("keeps the same files, at the same paths, for the next turn and the one after, with no new session", async () => {
    await grant(itemIds[0]);

    const first = await ensureHarnessKeyFiles(input, deps());
    const second = await ensureHarnessKeyFiles(input, deps());
    const third = await ensureHarnessKeyFiles(input, deps());

    expect(second?.environment).toEqual(first?.environment);
    expect(third?.environment).toEqual(first?.environment);
    expect(exists(first?.environment.P1_KEY_FILE_DEPLOY_TOKEN)).toBe(true);
    // One broker session, opened for the first write and closed at once; none for a turn that finds the file.
    expect(registered).toHaveLength(1);
    expect(revoked).toEqual([registered[0]?.session.id]);
    // And the audit says the file was written once, with the folder.
    const rows = store.listAudit(1000).filter((row) => row.action === "harness_key_file");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ principalType: "harness", principalId: "claude", detailCode: "folder:docs" });
    expect(JSON.stringify(store.listAudit(1000))).not.toContain(MATERIAL);
  });

  it("starts one file when two turns ask at once", async () => {
    await grant(itemIds[0]);

    const [one, two] = await Promise.all([ensureHarnessKeyFiles(input, deps()), ensureHarnessKeyFiles(input, deps())]);

    expect(one?.environment).toEqual(two?.environment);
    expect(registered).toHaveLength(1);
  });

  it("removes the files when the session's runtime is let go, a stop or a halt, and writes them again for the next turn", async () => {
    await grant(itemIds[0]);
    const first = await ensureHarnessKeyFiles(input, deps());
    const file = first?.environment.P1_KEY_FILE_DEPLOY_TOKEN;
    expect(exists(file)).toBe(true);

    await releaseHarnessKeyFiles(SESSION, "stopped");

    expect(readHarnessKeyFileEnvironment(SESSION)).toEqual({});
    await gone(file);
    await gone(path.dirname(file ?? ""));
    const again = await ensureHarnessKeyFiles(input, deps());
    expect(exists(again?.environment.P1_KEY_FILE_DEPLOY_TOKEN)).toBe(true);
  });

  it("removes a file whose grant is gone at the next turn, says so, and keeps the others where they were", async () => {
    await grant(itemIds[0]);
    const second = await grant(itemIds[1]);
    const first = await ensureHarnessKeyFiles(input, deps());
    await service.revokeGrant(operator, second.id);

    const next = await ensureHarnessKeyFiles(input, deps());

    expect(Object.keys(next?.environment ?? {})).toEqual(["P1_KEY_FILE_DEPLOY_TOKEN"]);
    expect(next?.environment.P1_KEY_FILE_DEPLOY_TOKEN).toBe(first?.environment.P1_KEY_FILE_DEPLOY_TOKEN);
    expect(next?.notice).toBe(
      "Arc: there is no file now for P1_KEY_FILE_DOCS_TOKEN (Docs token): the operator has withdrawn it. Ask your manager if you still need it.",
    );
    await gone(first?.environment.P1_KEY_FILE_DOCS_TOKEN);
    expect(exists(first?.environment.P1_KEY_FILE_DEPLOY_TOKEN)).toBe(true);
  });

  // Live on mai (2026-11-17): the agent that made the item revoked the harness's grant, and the harness was told the
  // operator had. The line names whoever withdrew it, and nobody when the key went another way.
  const pip: VaultAuthorizationContext = {
    principalType: "agent",
    principalId: "pip",
    agentId: "pip",
    projectId: "project-a",
    sessionKey: "agent:pip:harness-keys",
    runtimeIdentity: "uid:22001",
    consumer: "oc_vault",
    purpose: "share a key with a harness",
  };

  it("names who withdrew a key: the agent that did, by its id, and nobody for a key whose item is gone", async () => {
    const pipsItem = await service.createItem(pip, {
      metadata: { kind: "api-key", title: "Pip token", tags: [], aliases: [] },
      material: Buffer.from(MATERIAL),
    });
    keys = [{ itemId: pipsItem.id, env: "P1_KEY_FILE_PIP_TOKEN", label: "Pip token" }, keys[0]];
    const pipsGrant = await service.grantItem(pip, {
      itemId: pipsItem.id,
      principalType: "harness",
      principalId: "claude",
      projectId: "project-a",
      actions: ["discover", "use"],
    });
    await grant(itemIds[0]);
    expect((await ensureHarnessKeyFiles(input, deps()))?.notice).toBeUndefined();

    await service.revokeGrant(pip, pipsGrant.id);
    await service.deleteItem(operator, itemIds[0], { force: true });
    const next = await ensureHarnessKeyFiles(input, deps());

    expect(next?.environment).toEqual({});
    expect(next?.notice).toBe(
      "Arc: there is no file now for P1_KEY_FILE_PIP_TOKEN (Pip token): the agent pip has withdrawn it; " +
        "for P1_KEY_FILE_DEPLOY_TOKEN (Deploy token): it is no longer granted to you. Ask your manager if you still need them.",
    );
    expect(next?.notice).not.toContain("operator");
  });

  it("names whoever took the harness's last grant away, a grant for every project included, and nobody when the lookup fails", async () => {
    const item = await service.createItem(pip, {
      metadata: { kind: "api-key", title: "Pip token", tags: [], aliases: [] },
      material: Buffer.from(MATERIAL),
    });
    keys = [{ itemId: item.id, env: "P1_KEY_FILE_PIP_TOKEN", label: "Pip token" }];
    const fromPip = await service.grantItem(pip, {
      itemId: item.id,
      principalType: "harness",
      principalId: "claude",
      projectId: "project-a",
      actions: ["discover", "use"],
      expiresAt: Date.now() + 3_600_000,
    });
    const everywhere = await service.grantItem(operator, {
      itemId: item.id,
      principalType: "harness",
      principalId: "claude",
      projectId: null,
      actions: ["discover", "use"],
    });
    expect((await ensureHarnessKeyFiles(input, deps()))?.notice).toBeUndefined();

    // Pip's grant goes and the operator's still holds: the file stays, and nobody is named.
    await service.revokeGrant(pip, fromPip.id);
    const kept = await ensureHarnessKeyFiles(input, deps());
    expect(kept?.notice).toBeUndefined();
    expect(Object.keys(kept?.environment ?? {})).toEqual(["P1_KEY_FILE_PIP_TOKEN"]);

    await service.revokeGrant(operator, everywhere.id);
    const withdrawn =
      "Arc: there is no file now for P1_KEY_FILE_PIP_TOKEN (Pip token): the operator has withdrawn it. Ask your manager if you still need it.";
    expect((await ensureHarnessKeyFiles(input, deps()))?.notice).toBe(withdrawn);

    // A lookup that fails costs the turn nothing: it names nobody.
    vi.spyOn(service, "harnessGrantRevokedBy").mockImplementation(() => {
      throw new Error("database is locked");
    });
    expect((await ensureHarnessKeyFiles(input, deps()))?.notice).toBe(
      "Arc: there is no file now for P1_KEY_FILE_PIP_TOKEN (Pip token): it is no longer granted to you. Ask your manager if you still need it.",
    );
  });

  // The grant the operator revoked earlier is not the one the harness lost: it was given the key again since.
  it("names nobody once the harness is given the key again and only a block is written over it", async () => {
    keys = [keys[0]];
    const first = await grant(itemIds[0]);
    await service.revokeGrant(operator, first.id);
    await grant(itemIds[0]);
    await service.grantItem(operator, {
      itemId: itemIds[0],
      principalType: "harness",
      principalId: "claude",
      projectId: "project-a",
      effect: "deny",
      actions: ["use"],
    });

    expect((await ensureHarnessKeyFiles(input, deps()))?.notice).toBe(
      "Arc: there is no file now for P1_KEY_FILE_DEPLOY_TOKEN (Deploy token): it is no longer granted to you. Ask your manager if you still need it.",
    );
  });

  it("removes a withdrawn key's file while the session sits idle, and touches the rest so an age-based sweep leaves them", async () => {
    const granted = await grant(itemIds[0]);
    await grant(itemIds[1]);
    const first = await ensureHarnessKeyFiles(input, deps());
    const kept = path.dirname(first?.environment.P1_KEY_FILE_DOCS_TOKEN ?? "");
    const old = new Date(Date.now() - 3 * 24 * 60 * 60_000);
    fs.utimesSync(kept, old, old);
    await service.revokeGrant(operator, granted.id);

    await revalidateHarnessKeyFiles(deps());

    expect(Object.keys(readHarnessKeyFileEnvironment(SESSION))).toEqual(["P1_KEY_FILE_DOCS_TOKEN"]);
    await gone(first?.environment.P1_KEY_FILE_DEPLOY_TOKEN);
    expect(fs.statSync(kept).mtimeMs).toBeGreaterThan(Date.now() - 60_000);
  });

  it("forgets a file whose launcher has ended, and writes it again at the next turn", async () => {
    await grant(itemIds[0]);
    const first = await ensureHarnessKeyFiles(input, deps());
    const file = first?.environment.P1_KEY_FILE_DEPLOY_TOKEN;
    // The launcher ends by itself when its input closes, as it does when the gateway dies.
    liveHarnessKeyFiles(SESSION)?.get("P1_KEY_FILE_DEPLOY_TOKEN")?.child.stdin.end();
    await vi.waitFor(() => expect(readHarnessKeyFileEnvironment(SESSION)).toEqual({}), { timeout: 3_000 });

    const again = await ensureHarnessKeyFiles(input, deps());

    expect(exists(again?.environment.P1_KEY_FILE_DEPLOY_TOKEN)).toBe(true);
    expect(registered).toHaveLength(2);
    // A new launcher is a new directory; the old one went with its launcher.
    expect(file).not.toBe(again?.environment.P1_KEY_FILE_DEPLOY_TOKEN);
    await gone(file);
  });

  it("counts only the harness's own grant, in the project it is working in", async () => {
    await service.grantItem(operator, {
      itemId: itemIds[0],
      principalType: "agent",
      principalId: "claude",
      projectId: "project-a",
      actions: ["discover", "use"],
    });
    await grant(itemIds[1], "codex");
    expect((await ensureHarnessKeyFiles(input, deps()))?.environment).toEqual({});

    await grant(itemIds[0]);
    await grant(itemIds[1], "claude", "project-b");
    expect(Object.keys((await ensureHarnessKeyFiles(input, deps()))?.environment ?? {})).toEqual([
      "P1_KEY_FILE_DEPLOY_TOKEN",
    ]);

    // Moved to the other project, the harness holds the other grant.
    project = "project-b";
    const moved = await ensureHarnessKeyFiles(input, deps());
    expect(Object.keys(moved?.environment ?? {})).toEqual(["P1_KEY_FILE_DOCS_TOKEN"]);
  });

  it("writes nothing for a session started with no keys", async () => {
    keys = [];
    await expect(ensureHarnessKeyFiles(input, deps())).resolves.toBeUndefined();
    expect(registered).toEqual([]);
  });

  it("fails the turn in a plain sentence, with no file left, when the launcher cannot write one", async () => {
    await grant(itemIds[0]);
    useLauncher("exits-early");

    const failure = await ensureHarnessKeyFiles(input, deps()).catch((error: unknown) => error as Error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("A key file for this session could not be prepared");
    expect((failure as Error).message).toContain("the turn was not started");
    expect((failure as Error).message).not.toContain(MATERIAL);
    expect(readHarnessKeyFileEnvironment(SESSION)).toEqual({});
    // The broker session is spent either way.
    expect(revoked).toEqual([registered[0]?.session.id]);
  });

  it("refuses a file the launcher did not make owner-only, and one it never gets as far as writing", async () => {
    await grant(itemIds[0]);

    useLauncher("loose-mode");
    await expect(ensureHarnessKeyFiles(input, deps())).rejects.toThrow(/not an owner-only file/u);
    useLauncher("hangs");
    await expect(ensureHarnessKeyFiles(input, deps({ readyTimeoutMs: 400 }))).rejects.toThrow(
      /did not say where it put the file/u,
    );
    expect(readHarnessKeyFileEnvironment(SESSION)).toEqual({});
  });

  it("finds a file the launcher wrote but never named, by the pid in its directory's name", async () => {
    await grant(itemIds[0]);
    useLauncher("silent");

    const files = await ensureHarnessKeyFiles(input, deps({ readyTimeoutMs: 600 }));

    expect(fs.readFileSync(files?.environment.P1_KEY_FILE_DEPLOY_TOKEN ?? "", "utf8")).toBe(MATERIAL);
  });

  it("leaves no file behind when a stop arrives while the first turn is still writing them", async () => {
    await grant(itemIds[0]);

    const ensuring = ensureHarnessKeyFiles(input, deps());
    const releasing = releaseHarnessKeyFiles(SESSION, "stopped");
    await Promise.all([ensuring, releasing]);

    expect(readHarnessKeyFileEnvironment(SESSION)).toEqual({});
    await vi.waitFor(
      () => expect(fs.readdirSync(root).filter((name) => name.startsWith(".player-one-vault-materials-"))).toEqual([]),
      { timeout: 3_000 },
    );
  });

  it("removes a withdrawn key's file on the timer, with no turn and no one calling, and checks again for the rest", async () => {
    const granted = await grant(itemIds[0]);
    await grant(itemIds[1]);
    const first = await ensureHarnessKeyFiles(input, deps({ revalidateEveryMs: 30 }));
    await service.revokeGrant(operator, granted.id);

    await vi.waitFor(
      () => expect(Object.keys(readHarnessKeyFileEnvironment(SESSION))).toEqual(["P1_KEY_FILE_DOCS_TOKEN"]),
      {
        timeout: 3_000,
      },
    );
    await gone(first?.environment.P1_KEY_FILE_DEPLOY_TOKEN);
    // The check writes no audit row of its own: the rows say what was written, not how often it was looked at.
    expect(store.listAudit(1000).filter((row) => row.action === "access_check_use")).toEqual([]);
  });

  it("fails closed: a check that cannot answer three times in a row removes the file, one or two do not", async () => {
    await grant(itemIds[0]);
    const first = await ensureHarnessKeyFiles(input, deps());
    const file = first?.environment.P1_KEY_FILE_DEPLOY_TOKEN;
    const failing = vi.spyOn(service, "harnessHoldsUse").mockRejectedValue(new Error("the vault store is unavailable"));

    await revalidateHarnessKeyFiles(deps());
    await revalidateHarnessKeyFiles(deps());
    expect(exists(file)).toBe(true);

    // A check that answers again starts the count over.
    failing.mockRestore();
    await revalidateHarnessKeyFiles(deps());
    vi.spyOn(service, "harnessHoldsUse").mockRejectedValue(new Error("the vault store is unavailable"));
    await revalidateHarnessKeyFiles(deps());
    await revalidateHarnessKeyFiles(deps());
    expect(exists(file)).toBe(true);

    await revalidateHarnessKeyFiles(deps());
    expect(readHarnessKeyFileEnvironment(SESSION)).toEqual({});
    await gone(file);
  });

  it("writes a file again when it was deleted from under the session, and finds its path when the launcher's output was filtered", async () => {
    await grant(itemIds[0]);
    const first = await ensureHarnessKeyFiles(input, deps());
    const file = first?.environment.P1_KEY_FILE_DEPLOY_TOKEN ?? "";
    fs.rmSync(file);

    const again = await ensureHarnessKeyFiles(input, deps());

    expect(exists(again?.environment.P1_KEY_FILE_DEPLOY_TOKEN)).toBe(true);
    await releaseHarnessKeyFiles(SESSION);

    // A launcher whose printed path came out as [REDACTED]: the directory is found by the launcher's pid.
    useLauncher("redacted-path");
    const filtered = await ensureHarnessKeyFiles(input, deps());
    expect(fs.readFileSync(filtered?.environment.P1_KEY_FILE_DEPLOY_TOKEN ?? "", "utf8")).toBe(MATERIAL);
  });
});
