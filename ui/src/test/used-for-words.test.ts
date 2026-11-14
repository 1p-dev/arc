import { describe, expect, it } from "vitest";
import type { UsedForRow } from "@/gateway/accountUsedFor";
import { usedForNote } from "@/components/settings/used-for/usedForWords";

const off = (kind: UsedForRow["kind"], extra: Partial<UsedForRow> = {}): UsedForRow =>
  ({ kind, place: "not_routable", routable: false, phrase: "pay_per_use", canBill: true, decidedBy: "account", why: "plan_covers", ...extra }) as UsedForRow;

describe("the Used for note names a kind with its own capitals", () => {
  const nameOf = (id: string) => (id === "openai-codex:plus" ? "ChatGPT" : undefined);

  it("keeps the capitals of a kind in the plan-covers sentence, whichever kind it is", () => {
    expect(usedForNote(off("pdf-reading", { coveredBy: ["openai-codex:plus"] }), false, nameOf)).toBe("Off: ChatGPT covers Reading PDFs.");
    expect(usedForNote(off("image-generation", { coveredBy: ["openai-codex:plus"] }), false, nameOf)).toBe("Off: ChatGPT covers Making images.");
    expect(usedForNote(off("chat", { coveredBy: ["openai-codex:plus"] }), false, nameOf)).toBe("Off: ChatGPT covers Chat.");
  });

  it("keeps them when no plan account can be named", () => {
    expect(usedForNote(off("pdf-reading"), false, () => undefined)).toBe("Off: a plan you have covers Reading PDFs.");
  });
});
