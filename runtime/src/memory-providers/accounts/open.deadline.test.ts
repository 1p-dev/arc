import { afterEach, describe, expect, it, vi } from "vitest";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";

/**
 * A listing that does not come back is refused before the page gives up on
 * the request (30 s, after which it deletes the key it captured), so an add
 * never keeps an account whose key the page has already deleted.
 */

const provider = vi.hoisted(() => ({
  id: "fold-cloud",
  name: "Fold",
  spaces: { noun: { one: "space", many: "spaces" }, reportsHeld: true, list: vi.fn() },
}));
vi.mock("../registry.js", () => ({ addableProvider: () => provider }));

const { ACCOUNT_LISTING_DEADLINE_MS, listAccountServerSpaces } = await import("./open.js");

afterEach(() => {
  vi.useRealTimers();
});

describe("Listing an account's spaces has a deadline", () => {
  it("answers well inside the page's own 30 s", () => {
    expect(ACCOUNT_LISTING_DEADLINE_MS).toBeLessThanOrEqual(25_000);
  });

  it("refuses with its own code when the provider does not answer in time", async () => {
    vi.useFakeTimers();
    provider.spaces.list.mockReturnValue(new Promise(() => {}));
    const listing = listAccountServerSpaces("fold-cloud:1", {
      provider: "fold-cloud",
      url: "https://query.fold.example",
    });
    const settled = listing.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(ACCOUNT_LISTING_DEADLINE_MS);
    const error = await settled;
    expect(error).toBeInstanceOf(FoldSourcesError);
    expect((error as FoldSourcesError).code).toBe("memory_account_listing_timed_out");
    expect((error as FoldSourcesError).message).toBe(
      "Fold did not list the spaces this account reaches within 25 s, so nothing changed. Try again in a minute.",
    );
  });

  it("passes a provider's own refusal through as it is", async () => {
    provider.spaces.list.mockRejectedValue(new FoldSourcesError("fold_space_token_refused", "Fold refused the token."));
    await expect(
      listAccountServerSpaces("fold-cloud:1", { provider: "fold-cloud", url: "https://query.fold.example" }),
    ).rejects.toMatchObject({ code: "fold_space_token_refused" });
  });
});
