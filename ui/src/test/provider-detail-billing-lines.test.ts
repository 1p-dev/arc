import { describe, expect, it } from "vitest";
import { billingLines, kindsInWords } from "@/components/provider-detail/billing-lines";

/**
 * How an account bills, in the provider detail modal: the runtime's phrases
 * grouped, never worked out from the account's kind.
 */
describe("provider detail billing lines", () => {
  it("groups the uses by phrase, in the order the answer gives them", () => {
    expect(
      billingLines([
        { kind: "chat", phrase: "in_your_plan" },
        { kind: "image-generation", phrase: "plan_can_cost_extra" },
        { kind: "pdf-reading", phrase: "in_your_plan" },
      ]),
    ).toEqual([
      { phrase: "in_your_plan", kinds: ["Chat", "Reading PDFs"] },
      { phrase: "plan_can_cost_extra", kinds: ["Making images"] },
    ]);
  });

  it("gives no lines without an answer, so the modal claims nothing about billing", () => {
    expect(billingLines(undefined)).toEqual([]);
    expect(billingLines([])).toEqual([]);
  });

  it("says the uses as one phrase", () => {
    expect(kindsInWords(["Chat"])).toBe("Chat");
    expect(kindsInWords(["Chat", "Reading PDFs"])).toBe("Chat and reading PDFs");
    expect(kindsInWords(["Chat", "Describing images", "Reading PDFs"])).toBe("Chat, describing images and reading PDFs");
  });
});
