/**
 * The terms on a `harness-pool` card (an agent asking to add an account that bills to a coding harness's list): the
 * account with how it bills, where it goes, and who bills in the words of the page's ask-once dialog. Fixture names only.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { poolBillingDialogCopy, poolBillingSentence } from "@/lib/harness-pool-copy";
import { harnessPoolPlace, readHarnessPoolChange } from "./harness-pool-change";
import { HarnessPoolTerms } from "./HarnessPoolTerms";

afterEach(cleanup);

const WIRE = {
  kind: "harness-pool",
  harness: "codex",
  harnessLabel: "Codex",
  profileId: "openai:work-key",
  provider: "openai",
  label: "Work key",
  phrase: "pay_per_use",
};

describe("the harness-pool card's terms", () => {
  it("names the account and how it bills, where it goes, and who bills, as the dialog says it", () => {
    const change = readHarnessPoolChange(WIRE);
    expect(change).toBeDefined();
    const { container } = render(<HarnessPoolTerms change={change!} biller="OpenAI" />);
    expect(container.querySelector("[data-harness-pool-account]")?.textContent).toContain("Work key");
    expect(screen.getByText("Pay per use")).toHaveAttribute("data-billing", "pay_per_use");
    expect(container.querySelector("[data-harness-pool-place]")?.textContent).toBe("It goes at the end of Codex's accounts.");
    // The same sentence the page's dialog opens with: one yes, one wording.
    expect(container.querySelector("[data-harness-pool-billing]")?.textContent).toContain(poolBillingSentence("OpenAI", "Codex"));
    expect(poolBillingDialogCopy("OpenAI", "Codex").intro).toBe(poolBillingSentence("OpenAI", "Codex"));
  });

  it("says the place when the agent asked for one, counted from 1 as a person counts", () => {
    expect(harnessPoolPlace({ harnessLabel: "Codex", position: 0 })).toBe("It goes in at place 1 of Codex's accounts.");
    expect(harnessPoolPlace({ harnessLabel: "Codex", position: 2 })).toBe("It goes in at place 3 of Codex's accounts.");
    expect(readHarnessPoolChange({ ...WIRE, position: 1 })?.position).toBe(1);
  });

  it("reads nothing it cannot draw: a missing name, an unknown billing phrase, or a place that is not a place", () => {
    expect(readHarnessPoolChange({ ...WIRE, label: "" })).toBeUndefined();
    expect(readHarnessPoolChange({ ...WIRE, harnessLabel: undefined })).toBeUndefined();
    expect(readHarnessPoolChange({ ...WIRE, phrase: "free-for-all" })).toBeUndefined();
    expect(readHarnessPoolChange({ ...WIRE, position: -1 })?.position).toBeUndefined();
    expect(readHarnessPoolChange({ ...WIRE, position: 1.5 })?.position).toBeUndefined();
  });
});
