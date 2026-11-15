/**
 * Memory accounts over a real 1p.db file: the instance's own accounts listed
 * without rows, a paying account starting as only when you pick it until its
 * last step says yes, a refused key keeping nothing, and the same address
 * reaching the account it already has.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setPlayerOneDbPathForTests } from "../../player-one-db/database.js";

const spaces = vi.hoisted(() => ({ answer: [] as unknown[], refuse: null as Error | null }));
const grants = vi.hoisted(() => ({ linked: [] as string[], revoked: [] as string[] }));

vi.mock("./open.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./open.js")>()),
  listAccountServerSpaces: async () => {
    if (spaces.refuse) {
      throw spaces.refuse;
    }
    return spaces.answer;
  },
}));

vi.mock("../../knowledge/fold-source-credentials.js", () => ({
  linkFoldSourceCredential: async (principal: string) => {
    grants.linked.push(principal);
    return { grantCreated: true };
  },
  revokeFoldSourceCredentialGrant: async (principal: string) => {
    grants.revoked.push(principal);
    return true;
  },
}));

vi.mock("../../context-sources/service.js", () => ({ listSources: () => [] }));

const { addMemoryAccount, setMemoryAccountPlace, removeMemoryAccount } = await import("./service.js");
const { listMemoryAccounts } = await import("./views.js");
const { FoldSourcesError } = await import("../../knowledge/fold-sources/types.js");

const TOKEN = { source: "vault", provider: "player-one", id: "item-1" } as const;
let scratch = "";

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "memory-accounts-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  spaces.answer = [{ id: "team-notes", title: "Team notes", summary: "" }];
  spaces.refuse = null;
  grants.linked = [];
  grants.revoked = [];
});

afterEach(() => {
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("the Memory group of accounts", () => {
  it("lists the instance's chat index as its own, without adding it", () => {
    const own = listMemoryAccounts().filter((account) => account.own);
    expect(own[0]).toMatchObject({ provider: "instance-index", bills: "included", place: "automatic" });
  });

  it("starts a Fold account as only when you pick it, with its last step open, until the yes", async () => {
    const { account, spaces: found } = await addMemoryAccount({
      provider: "fold-cloud",
      url: "https://query.fold.example",
      credentialRef: TOKEN,
    });
    expect(found).toEqual(spaces.answer);
    expect(account).toMatchObject({
      provider: "fold-cloud",
      bills: "pay_per_use",
      place: "when-picked",
      stepOpen: true,
    });
    const answered = await setMemoryAccountPlace(account.id, "automatic", { confirm: true });
    expect(answered).toMatchObject({ place: "automatic", stepOpen: false });
  });

  it("uses a free Fold Community server automatically at once", async () => {
    const { account } = await addMemoryAccount({
      provider: "fold-community",
      url: "https://fold.example.org/",
      credentialRef: TOKEN,
    });
    expect(account).toMatchObject({
      name: "Fold Community at fold.example.org",
      bills: "free",
      takesSaves: false,
      place: "automatic",
      stepOpen: false,
    });
  });

  it("keeps nothing when the provider refuses the key, and takes back the grant it made", async () => {
    spaces.refuse = new FoldSourcesError("fold_space_token_refused", "Fold Spaces refused the token.");
    await expect(
      addMemoryAccount({ provider: "fold-cloud", url: "https://query.fold.example", credentialRef: TOKEN }),
    ).rejects.toThrow(/refused the token/);
    expect(listMemoryAccounts().filter((account) => !account.own)).toEqual([]);
    expect(grants.revoked).toEqual(grants.linked);
  });

  it("reaches the account it already has for the same address, keeping the place it was given", async () => {
    const first = await addMemoryAccount({
      provider: "fold-cloud",
      url: "https://query.fold.example",
      credentialRef: TOKEN,
    });
    await setMemoryAccountPlace(first.account.id, "automatic", { confirm: true });
    const again = await addMemoryAccount({
      provider: "fold-cloud",
      url: "https://query.fold.example/",
      credentialRef: TOKEN,
    });
    expect(again.account.id).toBe(first.account.id);
    expect(again.account.place).toBe("automatic");
    expect(listMemoryAccounts().filter((account) => !account.own)).toHaveLength(1);
  });

  it("needs a token for Fold and HTTPS for a server elsewhere", async () => {
    await expect(addMemoryAccount({ provider: "fold-cloud", url: "https://query.fold.example" })).rejects.toThrow(
      /needs a token/,
    );
    await expect(
      addMemoryAccount({ provider: "fold-community", url: "http://fold.example.org", credentialRef: TOKEN }),
    ).rejects.toThrow(/HTTPS/);
  });

  it("removes an account and its own grant on the key", async () => {
    const { account } = await addMemoryAccount({
      provider: "fold-cloud",
      url: "https://query.fold.example",
      credentialRef: TOKEN,
    });
    await expect(removeMemoryAccount(account.id)).resolves.toEqual({ removed: account.id, disconnected: [] });
    expect(listMemoryAccounts().filter((entry) => !entry.own)).toEqual([]);
    expect(grants.revoked).toContain(`memory-account:${account.id}`);
  });
});
