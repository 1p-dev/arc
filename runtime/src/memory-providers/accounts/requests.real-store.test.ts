/**
 * An approved memory card writes what the Accounts page's last step writes:
 * the account is used automatically and its step is answered. A card for an
 * account that is gone, or that bills another way now, changes nothing.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const { setPlayerOneDbPathForTests } = await import("../../player-one-db/database.js");
const { saveStoredMemoryAccount, readStoredMemoryAccount } = await import("./store.js");
const { addableProvider } = await import("../registry.js");
const { applyMemoryRequest, memoryPlaceChange } = await import("./requests.js");

let scratch = "";

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "memory-requests-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
});

afterEach(() => {
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

function fold() {
  return saveStoredMemoryAccount({
    id: "fold-cloud:1",
    provider: "fold-cloud",
    name: "Fold",
    url: "https://query.fold.example",
    place: "when-picked",
    confirmed: false,
  });
}

describe("an approved card to use a memory account automatically", () => {
  it("writes the place the last step writes, and answers the step", async () => {
    const account = await fold();
    const provider = addableProvider("fold-cloud")!;
    await applyMemoryRequest(memoryPlaceChange(account, provider, 1));
    expect(readStoredMemoryAccount(account.id)).toMatchObject({ place: "automatic", confirmed: true });
  });

  it("changes nothing when the account bills another way than the card said", async () => {
    const account = await fold();
    const change = { ...memoryPlaceChange(account, addableProvider("fold-cloud")!, 1), phrase: "free" as const };
    await expect(applyMemoryRequest(change)).rejects.toThrow(/Nothing was changed/);
    expect(readStoredMemoryAccount(account.id)).toMatchObject({ place: "when-picked", confirmed: false });
  });

  it("changes nothing for an account that is gone", async () => {
    const account = await fold();
    const change = { ...memoryPlaceChange(account, addableProvider("fold-cloud")!, 1), account: "fold-cloud:gone" };
    await expect(applyMemoryRequest(change)).rejects.toThrow(/no longer connected/);
  });

  it("names a server the operator runs by its host on the card", async () => {
    const account = await saveStoredMemoryAccount({
      id: "fold-community:1",
      provider: "fold-community",
      name: "Fold Community at fold.example.org",
      url: "https://fold.example.org",
      place: "automatic",
      confirmed: true,
    });
    const change = memoryPlaceChange(account, addableProvider("fold-community")!, 0);
    expect(change.sends).toContain("your Fold Community server at fold.example.org");
    expect(change.sends).not.toContain("counts");
  });
});
