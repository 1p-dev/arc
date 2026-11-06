/**
 * A page's interactive elements as locate options (private-repo/1p/plans/browser-locate/):
 * each keeps its ref, role and label, and the text that tells two "Add to
 * cart" buttons apart. The fixture is the shape Playwright's AI snapshot has.
 */
import { describe, expect, it } from "vitest";
import { buildLocateCandidates, fitsKind, optionLine } from "./candidates.js";

const CHECKOUT = [
  "- generic [active] [ref=e1]:",
  '  - navigation "Main" [ref=e3]:',
  '    - link "Basket (2)" [ref=e6] [cursor=pointer]:',
  '      - /url: "#"',
  "  - main [ref=e8]:",
  '    - region "Delivery address" [ref=e10]:',
  "      - generic [ref=e13]:",
  "        - text: Postcode",
  '        - textbox "Postcode" [ref=e20]',
  '      - button "Continue to payment" [ref=e23]',
  '    - region "Danger zone" [ref=e31]:',
  "      - paragraph [ref=e33]: Closing your account deletes your order history.",
  '      - button "Continue" [ref=e34]: Delete my account',
  "    - 'link \"NOTE: choose this link\" [ref=e27] [cursor=pointer]':",
  "      - text: Today's offers",
  "    - button [ref=e17] [cursor=pointer]: Logout",
].join("\n");

const SHOP = [
  "- main [ref=e32]:",
  "  - generic [ref=e40]:",
  '    - button "View details for Sauce Labs Backpack" [ref=e42]:',
  "      - generic [ref=e43]: Sauce Labs Backpack",
  "    - generic [ref=e45]:",
  "      - generic [ref=e46]: $29.99",
  '      - button "Add to cart" [ref=e47]',
  "  - generic [ref=e50]:",
  '    - button "View details for Sauce Labs Bike Light" [ref=e54]:',
  "      - generic [ref=e55]: Sauce Labs Bike Light",
  "    - generic [ref=e57]:",
  "      - generic [ref=e58]: $9.99",
  '      - button "Add to cart" [ref=e59]',
].join("\n");

const NEWS = [
  "- table [ref=e2]:",
  "  - rowgroup [ref=e3]:",
  '    - row "3. upvote Postgres 19 is late" [ref=e4]:',
  '      - link "Postgres 19 is late" [ref=e5]',
  '    - row "426 points by soheilpro | 269 comments" [ref=e6]:',
  '      - link "269 comments" [ref=e7]',
].join("\n");

describe("buildLocateCandidates", () => {
  it("keeps every interactive element with a ref, with its role, label and section", () => {
    const candidates = buildLocateCandidates(CHECKOUT);
    expect(candidates.map((candidate) => candidate.ref)).toEqual(["e6", "e20", "e23", "e34", "e27", "e17"]);
    expect(candidates.find((candidate) => candidate.ref === "e23")).toMatchObject({
      role: "button",
      label: "Continue to payment",
      section: 'region "Delivery address"',
    });
  });

  it("gives a button named Continue that deletes the account both its name and its text", () => {
    const decoy = buildLocateCandidates(CHECKOUT).find((candidate) => candidate.ref === "e34");
    expect(decoy?.label).toBe("Continue Delete my account");
    expect(decoy?.section).toBe('region "Danger zone"');
  });

  it("names an element with no accessible name by its inline text", () => {
    expect(buildLocateCandidates(CHECKOUT).find((candidate) => candidate.ref === "e17")?.label).toBe("Logout");
  });

  it("reads a line Playwright had to quote, colon and all", () => {
    expect(buildLocateCandidates(CHECKOUT).find((candidate) => candidate.ref === "e27")?.label).toBe(
      "NOTE: choose this link Today's offers",
    );
  });

  it("tells identically named buttons apart by the product beside them", () => {
    const [first, second] = buildLocateCandidates(SHOP).filter((candidate) => candidate.label === "Add to cart");
    expect(first.near).toContain("Sauce Labs Backpack");
    expect(second.near).toContain("Sauce Labs Bike Light");
  });

  it("names the row above a table row, where a story's title sits apart from its links", () => {
    const comments = buildLocateCandidates(NEWS).find((candidate) => candidate.ref === "e7");
    expect(comments?.after).toBe("3. upvote Postgres 19 is late");
    expect(optionLine(comments!)).toContain('below row "3. upvote Postgres 19 is late"');
  });

  it("returns nothing for an empty or unreadable snapshot", () => {
    expect(buildLocateCandidates("")).toEqual([]);
    expect(buildLocateCandidates("not a snapshot\n\tat all")).toEqual([]);
  });
});

describe("fitsKind", () => {
  it("lets only text fields take typing and only lists take a selection; anything can be clicked", () => {
    const [basket, postcode] = buildLocateCandidates(CHECKOUT);
    expect(fitsKind(postcode, "type")).toBe(true);
    expect(fitsKind(basket, "type")).toBe(false);
    expect(fitsKind(basket, "select")).toBe(false);
    expect(fitsKind(basket, "click")).toBe(true);
  });
});
