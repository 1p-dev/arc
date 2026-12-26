/**
 * The terms on a use_for card: each kind it switches on with how it bills, a typical cost, who bills, and "Your
 * data" with the provider's own pages from the catalogue. With no page in the catalogue it says to check the
 * provider's terms and claims nothing about them (Frank, 2026-11-16).
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AccountPlaceTerms, readAccountPlaceChange } from "./AccountPlaceTerms";

afterEach(cleanup);

const WIRE = {
  kind: "account-place",
  routingKind: "judgement",
  routingKinds: ["judgement"],
  profileId: "typesafe:default",
  provider: "typesafe",
  label: "TypeSafe",
  phrase: "pay_per_use",
  costs: ["Jev 1.13: $0.042 in, $0 out per 1M tokens"],
  sends: "It receives the text being judged and the questions asked about it.",
  terms: "https://typesafe.ai/legal/mca",
  dataUse: "https://typesafe.ai/legal/privacy-policy",
  stayOff: ["image-generation"],
};

describe("the use_for card's terms", () => {
  it("shows the kinds, the cost, who bills and the catalogue's links when it has them", () => {
    const change = readAccountPlaceChange(WIRE);
    expect(change).toBeDefined();
    const { container } = render(<AccountPlaceTerms change={change!} biller="TypeSafe" />);
    expect(container.querySelector('[data-account-place-kind="judgement"]')?.textContent).toContain("Decisions");
    expect(container.querySelector('[data-account-place-kind="judgement"]')?.textContent).toContain("Used automatically.");
    expect(container.querySelector("[data-account-place-costs]")?.textContent).toContain("Jev 1.13");
    expect(container.querySelector("[data-account-place-stay-off]")?.textContent).toContain("Making images");
    expect(screen.getByText(/TypeSafe bills for this/)).toBeTruthy();
    expect(screen.getByText(/the text being judged/)).toBeTruthy();
    expect(screen.getByRole("link", { name: /Read TypeSafe's terms/ }).getAttribute("href")).toBe(WIRE.terms);
    expect(screen.getByRole("link", { name: /How TypeSafe uses your data/ }).getAttribute("href")).toBe(WIRE.dataUse);
    expect(container.querySelector("[data-account-place-check-terms]")).toBeNull();
  });

  it("says to check the provider's terms when the catalogue has no page, and links nothing", () => {
    const { terms: _terms, dataUse: _dataUse, ...bare } = WIRE;
    const change = readAccountPlaceChange({ ...bare, provider: "brave", label: "Brave Search", routingKinds: ["web-search"], routingKind: "web-search" });
    const { container } = render(<AccountPlaceTerms change={change!} biller="Brave Search" />);
    expect(container.querySelector("[data-account-place-check-terms]")?.textContent).toContain("Check Brave Search's terms");
    expect(screen.queryAllByRole("link")).toEqual([]);
  });

  it("claims no bill and no price for an account that can't bill, and as before where that isn't known", () => {
    const inPlan = readAccountPlaceChange({ ...WIRE, phrase: "in_your_plan" });
    const { container } = render(<AccountPlaceTerms change={inPlan!} biller="GitHub Copilot" />);
    expect(screen.queryByText(/bills for this|charged to you/)).toBeNull();
    expect(container.querySelector("[data-account-place-costs]")).toBeNull();
    expect(
      screen.getByText("Once you allow it, Arc may use it without asking. You can turn the account off on the Accounts page at any time."),
    ).toBeTruthy();
    cleanup();

    const { phrase: _phrase, ...unknown } = WIRE;
    render(<AccountPlaceTerms change={readAccountPlaceChange(unknown)!} biller="TypeSafe" />);
    expect(screen.getByText(/TypeSafe bills for this/)).toBeTruthy();
  });

  it("never links a page that is not https", () => {
    const change = readAccountPlaceChange({ ...WIRE, terms: "javascript:alert(1)", dataUse: "http://example.com" });
    expect(change?.terms).toBeUndefined();
    expect(change?.dataUse).toBeUndefined();
  });
});
