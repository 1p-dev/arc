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
  it("names the account and how it bills, where it goes, and who bills", () => {
    const change = readHarnessPoolChange(WIRE);
    expect(change).toBeDefined();
    const { container } = render(<HarnessPoolTerms change={change!} biller="OpenAI" />);
    expect(container.querySelector("[data-harness-pool-account]")?.textContent).toContain("Work key");
    expect(screen.getByText("Pay per use")).toHaveAttribute("data-billing", "pay_per_use");
    expect(container.querySelector("[data-harness-pool-place]")?.textContent).toBe("It goes at the end of Codex's accounts.");
    // When it is used is the question's to say, so only the page's dialog says "without asking".
    const terms = container.querySelector("[data-harness-pool-billing]")?.textContent;
    expect(terms).toContain("OpenAI bills for this, and each use is charged to you.");
    expect(terms).not.toContain("without asking");
    expect(poolBillingDialogCopy("OpenAI", "Codex").intro).toBe(poolBillingSentence("OpenAI", "Codex"));
  });

  const billing = (wire: Record<string, unknown>, biller: string) => {
    const change = readHarnessPoolChange({ ...WIRE, ...wire });
    const { container } = render(<HarnessPoolTerms change={change!} biller={biller} />);
    return container.querySelector("[data-harness-pool-billing]")?.textContent;
  };

  it("says a pool can still use the account once it is out of the list, and what stops it everywhere", () => {
    expect(billing({ accountForm: "account" }, "OpenAI")).toBe(
      "OpenAI bills for this, and each use is charged to you. " +
        "You can take it out of Codex's accounts at any time. A chat paid by an account pool can still use it while it is in that pool. " +
        "To stop it everywhere in Arc, turn off Use in Arc for it in Accounts & Pools. What is already charged stays charged.",
    );
  });

  it("points a router's own connection to the switches of the accounts behind it, by what the runtime says it is", () => {
    const router = { profileId: "cliproxy:default", provider: "cliproxy" };
    expect(billing({ ...router, accountForm: "router-connection" }, "CLIProxyAPI")).toContain(
      "turn off Use in Arc for each one in Accounts & Pools",
    );
    cleanup();
    // A second connection is one too, whatever its id.
    expect(billing({ profileId: "work:default", provider: "work", accountForm: "router-connection" }, "Work")).toContain(
      "for each one",
    );
    cleanup();
    // With no account behind it, the connection has a switch of its own.
    expect(billing({ ...router, accountForm: "account" }, "CLIProxyAPI")).toContain("turn off Use in Arc for it in");
  });

  it("says what taking a computer's sign-in out stops, and names no switch it doesn't have", () => {
    const signIn = {
      harness: "antigravity",
      harnessLabel: "Antigravity CLI",
      profileId: "google-antigravity:studio-pc",
      provider: "google-antigravity",
      phrase: "in_your_plan",
      accountForm: "computer-sign-in",
    };
    expect(billing(signIn, "Antigravity")).toBe(
      "You can take it out of Antigravity CLI's accounts at any time. After that, no chat starts or resumes on it. A chat already open on it can go on until it closes.",
    );
    cleanup();
    expect(billing({ ...signIn, harness: "claude", harnessLabel: "Claude Code" }, "Antigravity")).toBe(
      "You can take it out of Claude Code's accounts at any time.",
    );
  });

  it("claims no bill for another project's plan account, and still does for a plan that can cost extra", () => {
    const plan = {
      harness: "claude",
      harnessLabel: "Claude Code",
      profileId: "anthropic:studio",
      provider: "anthropic",
      accountForm: "account",
    };
    expect(billing({ ...plan, phrase: "in_your_plan" }, "Claude")).toBe(
      "You can take it out of Claude Code's accounts at any time. " +
        "A chat paid by an account pool can still use it while it is in that pool. " +
        "To stop it everywhere in Arc, turn off Use in Arc for it in Accounts & Pools.",
    );
    cleanup();
    const extra = billing({ ...plan, phrase: "plan_can_cost_extra" }, "Claude");
    expect(extra).toContain("Claude bills for this, and each use is charged to you.");
    expect(extra).toContain("What is already charged stays charged.");
  });

  it("guesses nothing on a card raised before the runtime said what the account is: it names no switch", () => {
    for (const wire of [{}, { profileId: "cliproxy:default", provider: "cliproxy" }, { accountForm: "wallet" }]) {
      expect(billing(wire, "OpenAI")).toBe(
        "OpenAI bills for this, and each use is charged to you. " +
          "You can take it out of Codex's accounts at any time. A chat paid by an account pool can still use it while it is in that pool. " +
          "What is already charged stays charged.",
      );
      cleanup();
    }
    expect(billing({ phrase: "in_your_plan" }, "OpenAI")).toBe("You can take it out of Codex's accounts at any time.");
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
