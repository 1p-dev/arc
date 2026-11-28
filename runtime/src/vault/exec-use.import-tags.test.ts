/**
 * exec's `vaultImport` refuses the capture tags before the command runs (T-ad5e3b2c7f11): only a secure browser capture
 * writes `user-prompt` and `user-supplied`, and refusing at the save would run the command only to throw its output
 * away.
 */
import { describe, expect, it, vi } from "vitest";
import { prepareVaultExecImport } from "./exec-use.js";
import { VaultReservedTagError } from "./provenance.js";

const input = (tags?: string[]) => ({
  metadata: { name: "dropbox-app", ...(tags ? { tags } : {}) },
  agentId: "main",
  sessionKey: "agent:main:webchat:test",
  workspaceRoot: "/workspace",
  workdir: "/workspace",
  runtimeIdentity: "uid:22001",
});

describe("exec vaultImport and the capture tags", () => {
  for (const tags of [["user-prompt", "user-supplied"], [" user-supplied "]]) {
    it(`refuses ${JSON.stringify(tags)} before an import is opened`, async () => {
      const begin = vi.fn(() => ({ capability: "unused" }));
      await expect(prepareVaultExecImport(input(tags), { importStore: { begin } as never })).rejects.toBeInstanceOf(
        VaultReservedTagError,
      );
      expect(begin).not.toHaveBeenCalled();
    });
  }

  it("opens an import with ordinary tags", async () => {
    const begin = vi.fn(() => ({ capability: "cap-1" }));
    const prepared = await prepareVaultExecImport(input(["dropbox"]), { importStore: { begin } as never });
    expect(begin).toHaveBeenCalledTimes(1);
    expect(prepared.environment.PLAYER_ONE_VAULT_IMPORT_CAPABILITY).toBe("cap-1");
  });
});
