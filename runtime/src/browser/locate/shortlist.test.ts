/**
 * Narrowing a page's options: the exact-label match that needs no model, and
 * the shortlist that cuts a large page to what one question offers. Both
 * failures pinned here happened in the benchmark (2026-11-02): common words
 * outranked the target, and an English phrase could not reach German labels.
 */
import { describe, expect, it } from "vitest";
import type { LocateCandidate } from "./candidates.js";
import { closest, exactMatch, LOCATE_MAX_OPTIONS, PAGE_TOP_KEPT, shortlist } from "./shortlist.js";

function candidate(order: number, label: string, near = ""): LocateCandidate {
  return { ref: `e${order}`, role: "link", label, near, section: "", after: "", order };
}

/** A long article: hundreds of links whose context is full of common words. */
function article(target: LocateCandidate): LocateCandidate[] {
  const links = Array.from({ length: 600 }, (_, index) =>
    candidate(index + 100, `Link ${index}`, "the history of the city in the region and to the north"),
  );
  return [...links.slice(0, 450), target, ...links.slice(450)];
}

describe("shortlist", () => {
  it("keeps every candidate when they fit", () => {
    const few = [candidate(1, "Home"), candidate(2, "Shop")];
    expect(shortlist(few, "anything")).toEqual(few);
  });

  it("keeps at most the limit, in page order", () => {
    const kept = shortlist(article(candidate(999, "Legacy and reception")), "jump to the Legacy section");
    expect(kept).toHaveLength(LOCATE_MAX_OPTIONS);
    expect(kept.map((entry) => entry.order)).toEqual(kept.map((entry) => entry.order).toSorted((a, b) => a - b));
  });

  it("does not let common words outrank the element the phrase names", () => {
    const target = candidate(999, "Legacy and reception");
    expect(shortlist(article(target), "jump to the Legacy section in the article")).toContain(target);
  });

  it("always keeps the top of the page, so a phrase in another language still reaches its sign-in link", () => {
    const signIn = candidate(5, "Anmelden");
    const page = [
      signIn,
      ...Array.from({ length: 500 }, (_, index) => candidate(index + 10, `Abschnitt ${index}`, "in der Stadt")),
    ];
    expect(PAGE_TOP_KEPT).toBeGreaterThan(1);
    expect(shortlist(page, "log in")).toContain(signIn);
  });
});

describe("exactMatch", () => {
  const page = [candidate(1, "Sign in"), candidate(2, "Edit"), candidate(3, "Edit")];

  it("finds the one element whose label is the phrase, ignoring case and spacing", () => {
    expect(exactMatch(page, "  sign   IN ")?.ref).toBe("e1");
  });

  it("finds nothing when several labels match, so a model or the agent decides", () => {
    expect(exactMatch(page, "edit")).toBeNull();
  });

  it("finds nothing for a phrase that is not a whole label", () => {
    expect(exactMatch(page, "sign")).toBeNull();
  });
});

describe("closest", () => {
  it("names the candidates whose words match, best first, and none that share no word", () => {
    const page = [
      candidate(1, "Weekly digest"),
      candidate(2, "SMS notifications"),
      candidate(3, "Email notifications"),
    ];
    expect(closest(page, "turn off email notifications", 5).map((entry) => entry.ref)).toEqual(["e3", "e2"]);
  });

  it("still names elements that share a word every element shares (both buttons say Continue)", () => {
    const page = [candidate(23, "Continue to payment"), candidate(34, "Continue Delete my account")];
    expect(
      closest(page, "continue", 5)
        .map((entry) => entry.ref)
        .toSorted(),
    ).toEqual(["e23", "e34"]);
  });
});
