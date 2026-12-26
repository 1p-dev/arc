import { describe, expect, it } from "vitest";
import type { UsedForRow } from "@/gateway/accountUsedFor";
import { allowedWords, USED_FOR_WORDS, usedForCounts, usedForNote, usedForSummary } from "@/components/settings/used-for/usedForWords";

const off = (kind: UsedForRow["kind"], extra: Partial<UsedForRow> = {}): UsedForRow =>
  ({ kind, place: "not_routable", routable: false, phrase: "pay_per_use", canBill: true, decidedBy: "account", why: "plan_covers", ...extra }) as UsedForRow;

describe("the open Used for panel's counts", () => {
  it("count what the panel's own switches show, not what a coding harness or one model adds", () => {
    expect(usedForCounts([off("chat", { harnessBills: true })])).toBe("0 on, 1 off");
    expect(usedForCounts([off("chat", { routable: true, canBill: false, billingModels: ["paid-y"] })])).toBe("1 on, 0 off");
    expect(usedForCounts([off("chat", { routable: true })])).toBe("1 on, 0 off, 1 can bill");
  });
});

describe("the Used for note names a kind with its own capitals", () => {
  const nameOf = (id: string) => (id === "openai-codex:plus" ? "ChatGPT" : undefined);

  it("keeps the capitals of a kind in the plan-covers sentence, whichever kind it is", () => {
    expect(usedForNote(off("pdf-reading", { coveredBy: ["openai-codex:plus"] }), false, nameOf)).toBe(
      "Only when you pick it. ChatGPT covers Reading PDFs automatically.",
    );
    expect(usedForNote(off("image-generation", { coveredBy: ["openai-codex:plus"] }), false, nameOf)).toBe(
      "Only when you pick it. ChatGPT covers Making images automatically.",
    );
    expect(usedForNote(off("chat", { coveredBy: ["openai-codex:plus"] }), false, nameOf)).toBe(
      "Only when you pick it. ChatGPT covers Chat automatically.",
    );
  });

  it("keeps them when no plan account can be named", () => {
    expect(usedForNote(off("pdf-reading"), false, () => undefined)).toBe(
      "Only when you pick it. A plan you have covers Reading PDFs automatically.",
    );
  });
});

// Frank, 2026-11-16 (the production sweep's answer 2): the operator's yes to a use that bills is recorded, and the
// Used for row says when; a use that bills with no yes reads Needs your OK.
describe("the operator's yes on a Used for row", () => {
  const NOW = Date.UTC(2026, 10, 16, 12);
  const on = (extra: Partial<UsedForRow> = {}): UsedForRow =>
    ({ kind: "spoken-replies", place: "routable", routable: true, phrase: "pay_per_use", canBill: true, ...extra }) as UsedForRow;

  it("does not call a use automatic when its models for the kind are switched off", () => {
    const row = on({ kind: "embedding", modelsOff: true });
    expect(usedForNote(row, true, () => undefined)).toBe(USED_FOR_WORDS.modelsOff);
    expect(usedForNote({ ...row, routable: false }, false, () => undefined)).toBe(USED_FOR_WORDS.off);
    expect(usedForSummary([row, on()])).toBe("Used for Spoken replies.");
  });

  it("says when the operator allowed a use that bills, and when the upgrade found it on", () => {
    expect(usedForNote(on({ allowed: { by: "operator", at: NOW, via: "page" } }), true, () => undefined)).toBe(
      "Used automatically. Allowed by you on 16 Nov 2026.",
    );
    expect(usedForNote(on({ position: 2, allowed: { by: "upgrade", at: NOW, via: "upgrade" } }), true, () => undefined)).toBe(
      "Second choice. On before 16 Nov 2026.",
    );
  });

  it("says nothing of a yes for a use that cannot bill, or in the last step, where the switch is the person's", () => {
    expect(allowedWords(on({ canBill: false, phrase: "in_your_plan", allowed: { by: "operator", at: NOW, via: "add" } }))).toBeUndefined();
    expect(usedForNote(on({ allowed: { by: "operator", at: NOW, via: "add" } }), true, () => undefined, true)).toBe("Used automatically.");
  });

  it("reads Needs your OK for a use that bills and has no yes", () => {
    expect(usedForNote(off("chat", { why: "needs_ok" }), false, () => undefined)).toBe(USED_FOR_WORDS.needsOk);
  });
});

describe("the Used for note on a derived router account", () => {
  const nameOf = (id: string) =>
    id === "anthropic:frank" ? "Frank" : id === "openai-codex:sent" ? "SENT" : undefined;

  it("says the router covers the kind instead of Off when the per-account switch is off", () => {
    expect(
      usedForNote(
        off("chat", { phrase: "in_your_plan", canBill: false, coveredBy: ["anthropic:frank", "openai-codex:sent"] }),
        false,
        nameOf,
        false,
        "CLIProxyAPI",
      ),
    ).toBe("CLIProxyAPI covers Chat.");
    expect(
      usedForNote(
        off("image-generation", { phrase: "in_your_plan", canBill: false, coveredBy: ["openai-codex:sent"] }),
        false,
        nameOf,
        false,
        "CLIProxyAPI",
      ),
    ).toBe("CLIProxyAPI covers Making images.");
    expect(
      usedForNote(
        off("chat", { phrase: "in_your_plan", canBill: false, why: "placed_off" }),
        false,
        nameOf,
        false,
        "Home Router",
      ),
    ).toBe("Home Router covers Chat.");
  });

  it("keeps ordinary on, needs_ok, and held wording on a derived router account", () => {
    expect(
      usedForNote(
        { kind: "chat", place: "routable", routable: true, phrase: "in_your_plan", canBill: false, position: 1 } as UsedForRow,
        true,
        nameOf,
        false,
        "CLIProxyAPI",
      ),
    ).toBe("First choice.");
    expect(usedForNote(off("chat", { why: "needs_ok" }), false, nameOf, false, "CLIProxyAPI")).toBe(
      USED_FOR_WORDS.needsOk,
    );
    expect(usedForNote(off("chat", { why: "held" }), false, nameOf, false, "CLIProxyAPI")).toBe(USED_FOR_WORDS.held);
  });
});

// T-1207: an account switched off in Arc is used for nothing; its Used for rows never read "only when you pick it".
describe("a Used for row of an account off in Arc", () => {
  it("says it is not used, in and out of the last step and under a router", () => {
    const row = off("chat", { why: "not_used_in_arc", place: "routable" });
    expect(usedForNote(row, false, () => undefined)).toBe(USED_FOR_WORDS.notUsedInArc);
    expect(usedForNote(row, false, () => undefined, true)).toBe(USED_FOR_WORDS.notUsedInArc);
    expect(usedForNote(row, false, () => undefined, false, "CLIProxyAPI")).toBe(USED_FOR_WORDS.notUsedInArc);
  });
});
