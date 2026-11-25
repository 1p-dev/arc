import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import type { VaultAuthorizationContext } from "../../vault/types.js";

const holder = vi.hoisted(() => ({ service: undefined as unknown, contexts: [] as Array<{ projectId?: string }> }));
vi.mock("../../vault/runtime.js", () => ({ getVaultService: async () => holder.service }));
vi.mock("../../vault/access.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../vault/access.js")>();
  return {
    ...actual,
    createVaultHarnessContext: (...args: Parameters<typeof actual.createVaultHarnessContext>) => {
      holder.contexts.push({ projectId: args[0].projectId });
      return actual.createVaultHarnessContext(...args);
    },
  };
});
vi.mock("../../projects/store.js", () => ({
  getSessionProjectId: () => "project-a",
  getProject: () => ({ name: "Site" }),
}));

import { recordHarnessKeyStart, resolveHarnessStartKeys } from "./start-harness-keys.js";

const STARTER = "agent:main:subagent:manager";
const config = { agents: { list: [{ id: "main", default: true }] } };

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "operator-ui",
  projectId: "project-a",
  consumer: "vault-ui",
  purpose: "operator vault management",
  operator: true,
};

describe("the keys a manager starts a harness with", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;
  let itemId: string;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "start-harness-keys-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 5) },
        protection: "memory",
      }),
    });
    service = new VaultService({ store });
    await service.initialize();
    holder.service = service;
    itemId = (
      await service.createItem(operator, {
        metadata: { kind: "api-key", title: "npm publish token", tags: [], aliases: [] },
        material: Buffer.from("start-keys-secret"),
      })
    ).id;
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const ask = (keys: unknown, harness = "claude", starterKey = STARTER) =>
    resolveHarnessStartKeys({ keys, harness, starterKey, config });
  const grantHarness = (harnessId = "claude", projectId = "project-a") =>
    service.grantItem(operator, {
      itemId,
      principalType: "harness",
      principalId: harnessId,
      projectId,
      actions: ["discover", "use"],
    });

  it("starts with the keys the harness is granted, naming each variable and no value", async () => {
    await grantHarness();
    const answer = await ask([`vault:{${itemId}}`]);
    expect(answer).toEqual({
      ok: true,
      keys: [{ itemId, env: "P1_KEY_FILE_NPM_PUBLISH_TOKEN", label: "npm publish token" }],
    });
    expect(JSON.stringify(answer)).not.toContain("start-keys-secret");
  });

  it("refuses a key the harness is not granted, in the words that ask for it", async () => {
    const answer = await ask([`vault:{${itemId}}`]);
    expect(answer).toMatchObject({ ok: false });
    const error = (answer as { error: string }).error;
    expect(error).toContain(itemId);
    expect(error).toContain("not granted to the claude harness in project Site");
    expect(error).toContain("oc_vault action=access_request");
    expect(error).toContain("access file");
    expect(error).toContain("Nothing was started.");
  });

  it("counts no grant but the harness's own, in its project", async () => {
    await service.grantItem(operator, {
      itemId,
      principalType: "project",
      principalId: "project-a",
      projectId: "project-a",
      actions: ["discover", "use"],
    });
    await service.grantItem(operator, {
      itemId,
      principalType: "agent",
      principalId: "claude",
      projectId: "project-a",
      actions: ["discover", "use"],
    });
    expect(await ask([`vault:{${itemId}}`])).toMatchObject({ ok: false });
    await grantHarness("codex");
    expect(await ask([`vault:{${itemId}}`])).toMatchObject({ ok: false });
    await grantHarness("claude", "project-b");
    expect(await ask([`vault:{${itemId}}`])).toMatchObject({ ok: false });
    await grantHarness("claude", "project-a");
    expect(await ask([`vault:{${itemId}}`])).toMatchObject({ ok: true });
  });

  it("refuses an item that does not exist as it refuses one that is not granted", async () => {
    expect(await ask(["vault:{no-such-item}"])).toMatchObject({ ok: false });
  });

  it("refuses a list that is not references, before it asks the Vault anything", async () => {
    await grantHarness();
    expect(await ask(["an-opaque-value-0123456789"])).toMatchObject({ ok: false });
    expect(await ask(`vault:{${itemId}}`)).toMatchObject({ ok: false });
  });

  it("refuses a starter with no Vault surface, and a harness the operator does not allow", async () => {
    await grantHarness();
    expect(await ask([`vault:{${itemId}}`], "claude", "agent:passthrough:main")).toMatchObject({ ok: false });
    const limited = { ...config, acp: { allowedAgents: ["codex"] } };
    expect(
      await resolveHarnessStartKeys({
        keys: [`vault:{${itemId}}`],
        harness: "claude",
        starterKey: STARTER,
        config: limited,
      }),
    ).toMatchObject({ ok: false });
  });

  it("leaves a durable row for each key a started harness holds: who started it and where, never a value", async () => {
    await grantHarness();
    await recordHarnessKeyStart({
      keys: [{ itemId, env: "P1_KEY_FILE_NPM_PUBLISH_TOKEN", label: "npm publish token" }],
      harness: "claude",
      cwd: "/work/shop-api/.worktrees/parser",
      starterKey: STARTER,
    });

    const rows = store.listAudit(1000).filter((row) => row.action === "harness_key_file_start");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      itemId,
      principalType: "harness",
      principalId: "claude",
      detailCode: "folder:parser by:main",
    });
    expect(JSON.stringify(store.listAudit(1000))).not.toContain("start-keys-secret");
  });

  // A-1125-54: a start that files the harness chat under another project is checked, and recorded, in that project, which
  // is where the harness reads its keys at every turn (`harness-key-files.ts`), not in the starter's.
  describe("when the start names the project the harness works in", () => {
    const askIn = (projectId: string) =>
      resolveHarnessStartKeys({
        keys: [`vault:{${itemId}}`],
        harness: "claude",
        starterKey: STARTER,
        config,
        projectId,
      });

    it("allows a grant held in the named project, though the starter's own project holds none", async () => {
      await grantHarness("claude", "project-b");
      expect(await askIn("project-b")).toMatchObject({ ok: true });
    });

    it("refuses a grant held only in the starter's project, naming the project it is checked in", async () => {
      await grantHarness("claude", "project-a");
      const answer = await askIn("project-b");
      expect(answer).toMatchObject({ ok: false });
      expect((answer as { error: string }).error).toContain("in project");
      expect(await ask([`vault:{${itemId}}`])).toMatchObject({ ok: true });
    });

    it("builds the Vault's check from the named project, and the starter's when none is named", async () => {
      await grantHarness("claude", "project-b");
      holder.contexts.length = 0;
      await askIn("project-b");
      await ask([`vault:{${itemId}}`]);
      expect(holder.contexts).toEqual([{ projectId: "project-b" }, { projectId: "project-a" }]);
    });

    it("records the audit row of the start under the named project", async () => {
      await grantHarness("claude", "project-b");
      holder.contexts.length = 0;
      await recordHarnessKeyStart({
        keys: [{ itemId, env: "P1_KEY_FILE_NPM_PUBLISH_TOKEN", label: "npm publish token" }],
        harness: "claude",
        cwd: "/work/shop-api",
        starterKey: STARTER,
        projectId: "project-b",
      });
      expect(holder.contexts).toEqual([{ projectId: "project-b" }]);
    });
  });

  it("asks nothing of the Vault for an empty list", async () => {
    expect(await ask([])).toEqual({ ok: true, keys: [] });
  });
});
