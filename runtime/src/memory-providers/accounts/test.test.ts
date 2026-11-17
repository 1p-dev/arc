import { beforeEach, describe, expect, it, vi } from "vitest";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import { testMemoryAccount } from "./test.js";

const mocks = vi.hoisted(() => ({ listAccountServerSpaces: vi.fn(), requireStoredMemoryAccount: vi.fn() }));
vi.mock("./open.js", () => ({ listAccountServerSpaces: mocks.listAccountServerSpaces }));
vi.mock("./views.js", () => ({ requireStoredMemoryAccount: mocks.requireStoredMemoryAccount }));

const FOLD = {
  id: "fold-cloud:1",
  provider: "fold-cloud",
  name: "Fold",
  url: "https://fold.example.test",
  place: "when-picked",
  confirmed: true,
  createdAt: 0,
  updatedAt: 0,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireStoredMemoryAccount.mockReturnValue(FOLD);
});

describe("Test on a memory account lists what its key can reach", () => {
  it("counts a Fold account's spaces", async () => {
    mocks.listAccountServerSpaces.mockResolvedValue([
      { id: "docs-1", title: "Docs", summary: "" },
      { id: "docs-2", title: "Notes", summary: "" },
    ]);
    const result = await testMemoryAccount({ provider: "fold-cloud", id: "fold-cloud:1" });
    expect(result).toMatchObject({
      ok: true,
      provider: "fold-cloud",
      account: "fold-cloud:1",
      via: "own",
      method: "Listed the spaces its token can reach",
      detail: "2 spaces",
    });
  });

  it("reads a refused token as the key refused, in the provider's words", async () => {
    mocks.listAccountServerSpaces.mockRejectedValue(
      new FoldSourcesError("fold_space_token_refused", "Fold refused the token. Use a personal access token."),
    );
    const result = await testMemoryAccount({ provider: "fold-cloud", id: "fold-cloud:1" });
    expect(result).toMatchObject({
      ok: false,
      reason: "auth",
      message: "Fold refused the token. Use a personal access token.",
    });
  });

  it("reads a listing that ran past its deadline as a timeout", async () => {
    mocks.listAccountServerSpaces.mockRejectedValue(
      new FoldSourcesError("memory_account_listing_timed_out", "Fold did not list the spaces within 25 s."),
    );
    const result = await testMemoryAccount({ provider: "fold-cloud", id: "fold-cloud:1" });
    expect(result).toMatchObject({ ok: false, reason: "timeout", message: "Fold did not list the spaces within 25 s." });
  });

  it("refuses an account of another memory provider", async () => {
    await expect(testMemoryAccount({ provider: "fold-community", id: "fold-cloud:1" })).rejects.toThrow(/not found/);
    expect(mocks.listAccountServerSpaces).not.toHaveBeenCalled();
  });
});
