// An agent unlocks an encrypted import with the code the user gave, typed or as
// a Vault item (import-unlock-run.ts, D-1207). The page's unlock core does the
// check; these pin what the agent path adds: only the import's own header, try
// limits that re-staging and many headers cannot reset, and the value nowhere
// but the unlock.

import { copyFileSync, createWriteStream, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import archiver from "archiver";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createVaultAgentContext } from "../../vault/access.js";
import { formatPartFileName } from "../full-contracts.js";
import { discardImport } from "../import-discard.js";
import { forgetImportUnlock, isImportUnlocked } from "../import-unlock.js";
import { BackupPassphrase, createAgeEncryptStream } from "../part-encryption.js";
import { createImportArchiveTool, createImportUnlockTool } from "./import-tools.js";
import { parseAgentUnlock } from "./import-unlock-input.js";
import { unlockForAgent, vaultCallerFor } from "./import-unlock-run.js";

const writeAudit = vi.hoisted(() => vi.fn());
vi.mock("../audit.js", () => ({ writeAudit, listAudit: () => [] }));
// The staging owner, pointed at one folder per import id.
const staged = vi.hoisted(() => ({
  dirs: new Map<string, string>(),
  refreshStagedImport: vi.fn(async () => undefined),
}));
vi.mock("../import-staging.js", async () => {
  const { readdirSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { formatPartFileName, parsePartFileName } = await import("../full-contracts.js");
  return {
    listStagedPartPaths: (importId: string) => {
      const dir = staged.dirs.get(importId);
      return dir
        ? readdirSync(dir).flatMap((name) => {
            const parsed = parsePartFileName(name);
            return parsed && name === formatPartFileName(parsed.exportId, parsed.partNumber, parsed.encrypted)
              ? [{ partNumber: parsed.partNumber, path: join(dir, name) }]
              : [];
          })
        : [];
    },
    refreshStagedImport: staged.refreshStagedImport,
    discardImportStaging: vi.fn(),
  };
});
vi.mock("../move/readers.js", () => ({
  pullAgeHeaderBase64: () => null,
  isPullFeedingImport: () => false,
  endPullOfCancelledImport: async () => undefined,
}));
vi.mock("../registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../registry.js")>()),
  getImport: (id: string) => (id.startsWith("import") ? { id, status: "staged" } : undefined),
  updateImportStatus: vi.fn(),
}));
vi.mock("../import-background.js", () => ({ hasBackgroundWork: () => false }));
const patchRestoreState = vi.hoisted(() => vi.fn());
vi.mock("../restore-state.js", () => ({
  noteImportUnlocked: () => undefined,
  unreleasedHold: () => false,
  patchRestoreState,
}));
// Every line any subsystem logs, to grep a secret out of.
const logged = vi.hoisted(() => [] as string[]);
vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () =>
    new Proxy(
      {},
      {
        get: (_target, key) =>
          key === "child"
            ? () => ({ warn: () => undefined })
            : (...args: unknown[]) => logged.push(JSON.stringify(args)),
      },
    ),
}));

const PASSPHRASE = "agent unlock canary 41"; // secret-scan-ok: test passphrase
const WRONG = "agent unlock wrong guess 42"; // secret-scan-ok: test passphrase
const EXPORT_ID = "agt123";

async function writeEncryptedPart(dir: string, partNumber = 1, passphrase = PASSPHRASE): Promise<string> {
  const file = path.join(dir, formatPartFileName(EXPORT_ID, partNumber, true));
  const archive = archiver("zip");
  const done = pipeline(
    archive,
    await createAgeEncryptStream(BackupPassphrase.from(passphrase), { logN: 10 }),
    createWriteStream(file),
  );
  archive.append(Buffer.from(`part ${partNumber}`), { name: "part.json" });
  await archive.finalize();
  await done;
  return file;
}

/** Everything the agent or the audit saw, as one string, to grep a secret out of. */
function seen(...values: unknown[]): string {
  return JSON.stringify([values, writeAudit.mock.calls, logged]);
}

describe("an agent's unlock", () => {
  let root: string;
  let counter = 0;
  const ids: string[] = [];

  const newImport = (dir?: string): { importId: string; dir: string } => {
    counter += 1;
    const importId = `import${counter}${Date.now().toString(36)}`;
    const folder = dir ?? path.join(root, importId);
    mkdirSync(folder, { recursive: true });
    staged.dirs.set(importId, folder);
    ids.push(importId);
    return { importId, dir: folder };
  };
  const vault = { agentId: "main", sessionKey: "agent:main:main" };

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "agent-unlock-"));
    writeAudit.mockClear();
    staged.refreshStagedImport.mockClear();
    patchRestoreState.mockClear();
    logged.length = 0;
  });

  afterEach(() => {
    for (const id of ids.splice(0)) {
      forgetImportUnlock(id);
      staged.dirs.delete(id);
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("reads the unlock argument strictly, and keeps a code exactly as given", () => {
    expect(parseAgentUnlock(undefined)).toBeUndefined();
    expect(parseAgentUnlock({ code: "  spaced code  " })).toEqual({ code: "  spaced code  " });
    expect(parseAgentUnlock({ vaultRef: " vault:{item-1} " })).toEqual({ vaultRef: "vault:{item-1}" });
    for (const bad of [
      { code: 1234 },
      { code: PASSPHRASE, vaultRef: "vault:{item-1}" },
      { code: PASSPHRASE, note: "extra" },
      {},
      "vault:{item-1}",
      [PASSPHRASE],
      { vaultRef: "item-1" },
      { vaultRef: "vault:{a b}" },
      { code: "" },
    ]) {
      const parsed = parseAgentUnlock(bad);
      expect(parsed && "refusal" in parsed, JSON.stringify(bad)).toBe(true);
      // A refusal never repeats what was passed.
      expect(JSON.stringify(parsed)).not.toContain(PASSPHRASE);
    }
  });

  it("unlocks with a typed code, and the audit says typed, never the code", async () => {
    const { importId, dir } = newImport();
    await writeEncryptedPart(dir);
    const outcome = await unlockForAgent({ importId, unlock: { code: PASSPHRASE }, vault, actor: "agent:main" });
    expect(outcome).toEqual({ ok: true, source: "typed" });
    expect(isImportUnlocked(importId)).toBe(true);
    expect(writeAudit).toHaveBeenCalledWith("agent:main", "import.unlock", importId, {
      outcome: "unlocked",
      source: "typed",
    });
    expect(seen(outcome)).not.toContain(PASSPHRASE);
  });

  it("unlocks with a Vault item resolved as the agent, zeroing the value, and audits the item id only", async () => {
    const { importId, dir } = newImport();
    await writeEncryptedPart(dir);
    let material: Buffer | undefined;
    const resolveVaultItem = vi.fn(async (_vault: unknown, itemId: string) => {
      expect(itemId).toBe("item-7");
      material = Buffer.from(PASSPHRASE, "utf8");
      return material;
    });
    const outcome = await unlockForAgent(
      { importId, unlock: { vaultRef: "vault:{item-7}" }, vault, actor: "agent:main" },
      { resolveVaultItem },
    );
    expect(outcome).toEqual({ ok: true, source: "vault" });
    expect(resolveVaultItem).toHaveBeenCalledWith(vault, "item-7");
    expect(material?.every((byte) => byte === 0)).toBe(true);
    expect(writeAudit).toHaveBeenCalledWith("agent:main", "import.unlock", importId, {
      outcome: "unlocked",
      source: "vault",
      vaultItemId: "item-7",
    });
    expect(seen(outcome)).not.toContain(PASSPHRASE);
  });

  it("says only that the item is not usable when the Vault refuses it", async () => {
    const { importId, dir } = newImport();
    await writeEncryptedPart(dir);
    const outcome = await unlockForAgent(
      { importId, unlock: { vaultRef: "vault:{item-8}" }, vault, actor: "agent:main" },
      {
        resolveVaultItem: async () => {
          throw new Error(`policy_denied for "Frank's secret title" ${PASSPHRASE}`);
        },
      },
    );
    expect(outcome).toMatchObject({ ok: false, refusal: "vault_ref_refused" });
    expect(JSON.stringify(outcome)).toContain("item-8");
    expect(JSON.stringify(outcome)).not.toMatch(/secret title|policy_denied/);
    expect(seen(outcome)).not.toContain(PASSPHRASE);
    expect(isImportUnlocked(importId)).toBe(false);
  });

  it("checks only the import's own header: with no part staged it refuses, whatever header the agent has", async () => {
    const { importId } = newImport();
    const outcome = await unlockForAgent({ importId, unlock: { code: PASSPHRASE }, vault, actor: "agent:main" });
    expect(outcome).toMatchObject({ ok: false, refusal: "no_part" });
    expect(isImportUnlocked(importId)).toBe(false);
  });

  it("gives no fresh tries when the same parts are staged again as a new import", async () => {
    const first = newImport();
    const part = await writeEncryptedPart(first.dir);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await expect(
        unlockForAgent({ importId: first.importId, unlock: { code: WRONG }, vault, actor: "agent:main" }),
      ).resolves.toMatchObject({ refusal: "wrong_passphrase" });
    }
    const second = newImport();
    copyFileSync(part, path.join(second.dir, path.basename(part)));
    // The right code too: the header's own count is spent.
    await expect(
      unlockForAgent({ importId: second.importId, unlock: { code: PASSPHRASE }, vault, actor: "agent:main" }),
    ).resolves.toMatchObject({ ok: false, refusal: "too_many_attempts" });
  });

  it("limits one Vault item's code across many headers", async () => {
    const resolveVaultItem = async () => Buffer.from(WRONG, "utf8");
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const { importId, dir } = newImport();
      await writeEncryptedPart(dir);
      await expect(
        unlockForAgent(
          { importId, unlock: { vaultRef: "vault:{item-many}" }, vault, actor: "agent:main" },
          { resolveVaultItem },
        ),
      ).resolves.toMatchObject({ refusal: "wrong_passphrase" });
    }
    const { importId, dir } = newImport();
    await writeEncryptedPart(dir);
    await expect(
      unlockForAgent(
        { importId, unlock: { vaultRef: "vault:{item-many}" }, vault, actor: "agent:main" },
        { resolveVaultItem },
      ),
    ).resolves.toMatchObject({ ok: false, refusal: "too_many_attempts" });
  });

  it("forgets the code when the import is discarded", async () => {
    const { importId, dir } = newImport();
    await writeEncryptedPart(dir);
    await expect(
      unlockForAgent({ importId, unlock: { code: PASSPHRASE }, vault, actor: "agent:main" }),
    ).resolves.toMatchObject({ ok: true });
    expect(isImportUnlocked(importId)).toBe(true);
    await expect(discardImport({ importId, actor: "agent:main", onlyWhenIdle: true })).resolves.toEqual({ ok: true });
    expect(isImportUnlocked(importId)).toBe(false);
  });

  it("resolves a harness agent's Vault item as the harness, and any other agent as itself", () => {
    const harnessOf = (id: string) => (id === "builder" ? "claude" : id);
    expect(vaultCallerFor({ agentId: "claude", sessionKey: "agent:claude:acp:1" }).harness).toEqual({
      recipientId: "claude",
    });
    expect(vaultCallerFor({ agentId: "builder", sessionKey: "agent:builder:acp:1" }, harnessOf).harness).toEqual({
      recipientId: "builder",
    });
    expect(vaultCallerFor({ agentId: "main", sessionKey: "agent:main:main" }, harnessOf).harness).toBeUndefined();
    // A harness the operator does not allow stays the harness, and the Vault context refuses it:
    // it never falls back to an agent principal that project shares would reach.
    const disallowed = vaultCallerFor({
      agentId: "claude",
      sessionKey: "agent:claude:acp:1",
      config: { acp: { allowedAgents: ["codex"] } } as never,
    });
    expect(disallowed.harness).toEqual({ recipientId: "claude" });
    expect(() => createVaultAgentContext(disallowed, { consumer: "backup-unlock", purpose: "test" })).toThrow(
      /vault_surface_unavailable/,
    );
  });

  it("refuses an import that does not exist before touching the Vault", async () => {
    const resolveVaultItem = vi.fn(async () => Buffer.from(PASSPHRASE));
    await expect(
      unlockForAgent(
        { importId: "nope", unlock: { vaultRef: "vault:{item-9}" }, vault, actor: "agent:main" },
        { resolveVaultItem },
      ),
    ).resolves.toMatchObject({ ok: false, refusal: "not_found" });
    expect(resolveVaultItem).not.toHaveBeenCalled();
  });
  it("records unlockVaultItemId only after a successful vault unlock on that import, never on typed code, failure, or page unlock", async () => {
    const first = newImport();
    const second = newImport();
    await writeEncryptedPart(first.dir);
    await writeEncryptedPart(second.dir);

    // Wrong passphrase with a Vault ref must NOT record unlockVaultItemId.
    const wrong = await unlockForAgent(
      { importId: first.importId, unlock: { vaultRef: "vault:{item-wrong}" }, vault, actor: "agent:main" },
      { resolveVaultItem: async () => Buffer.from(WRONG) },
    );
    expect(wrong.ok).toBe(false);
    expect(patchRestoreState).not.toHaveBeenCalled();

    // Successful Vault unlock on first import records exact item id for first import only.
    const okFirst = await unlockForAgent(
      { importId: first.importId, unlock: { vaultRef: "vault:{item-1}" }, vault, actor: "agent:main" },
      { resolveVaultItem: async () => Buffer.from(PASSPHRASE) },
    );
    expect(okFirst).toEqual({ ok: true, source: "vault" });
    expect(patchRestoreState).toHaveBeenCalledWith(first.importId, { unlockVaultItemId: "item-1" });

    // Unlocking a second import with a different Vault item patches only the second import.
    patchRestoreState.mockClear();
    const okSecond = await unlockForAgent(
      { importId: second.importId, unlock: { vaultRef: "vault:{item-2}" }, vault, actor: "agent:main" },
      { resolveVaultItem: async () => Buffer.from(PASSPHRASE) },
    );
    expect(okSecond).toEqual({ ok: true, source: "vault" });
    expect(patchRestoreState).toHaveBeenCalledTimes(1);
    expect(patchRestoreState).toHaveBeenCalledWith(second.importId, { unlockVaultItemId: "item-2" });

    // Typed code unlock clears/sets null rather than exempting any Vault item.
    patchRestoreState.mockClear();
    const third = newImport();
    await writeEncryptedPart(third.dir);
    const okTyped = await unlockForAgent({
      importId: third.importId,
      unlock: { code: PASSPHRASE },
      vault,
      actor: "agent:main",
    });
    expect(okTyped).toEqual({ ok: true, source: "typed" });
    expect(patchRestoreState).toHaveBeenCalledWith(third.importId, { unlockVaultItemId: null });
  });
});

describe("the import tools' unlock argument", () => {
  const ctx = { agentId: "main", sessionKey: "agent:main:main", platformVersion: "test" };

  it("refuses a malformed unlock before anything runs, without repeating the code", async () => {
    const cases: Array<[unknown, RegExp]> = [
      [{ code: PASSPHRASE, vaultRef: "vault:{x}" }, /exactly one of vaultRef/],
      [{ code: PASSPHRASE, other: 1 }, /exactly one of vaultRef/],
      [{ code: 5 }, /code must be the backup's unlock code/],
      [{ vaultRef: PASSPHRASE }, /vaultRef must be a Vault item's reference/],
    ];
    for (const [unlock, refusal] of cases) {
      for (const tool of [createImportUnlockTool(ctx), createImportArchiveTool(ctx)]) {
        const result = await tool.execute("call", { importId: "import1", workspaceId: "w", paths: ["p"], unlock });
        const text = JSON.stringify(result);
        expect(text, tool.name).toMatch(refusal);
        expect(text, tool.name).not.toContain(PASSPHRASE);
      }
    }
  });

  it("requires unlock on import_unlock", async () => {
    const result = await createImportUnlockTool(ctx).execute("call", { importId: "import1" });
    expect(JSON.stringify(result)).toMatch(/unlock is required/);
  });

  it("describes the code as never echoed and points at no page", () => {
    for (const tool of [createImportUnlockTool(ctx), createImportArchiveTool(ctx)]) {
      const text = JSON.stringify([tool.description, tool.parameters]);
      expect(text, tool.name).toMatch(/[Nn]ever echoed/);
      expect(text, tool.name).not.toMatch(/\bpage\b(?! exported)/);
    }
  });
});
