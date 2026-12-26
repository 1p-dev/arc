import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { accountGoesOnWords } from "./permission-requests-account-goes-on.js";
import {
  describePermissionChangeAsked,
  describePermissionRequest,
  describePermissionRequestOutcome,
  normalizePermissionRequestChange,
  permissionRequestKindIsInstanceWide,
} from "./permission-requests.js";

// The cards an agent's choice outside routing raises (canon/agent-model-choice.ts): a model allowed for a kind, an
// account put up for a kind, and a chat route whose rows are outside routing, one chat's own included.

const parties = { requester: "Nova", target: "Nova", self: true };

describe("the cards for a choice outside routing", () => {
  it("reads a model allowed for a kind, and asks about the instance", () => {
    const parsed = normalizePermissionRequestChange({
      kind: "model-allow",
      routingKind: "chat",
      provider: "openai",
      rowKey: "openai/gpt-6",
      label: "GPT-6",
    });
    expect(parsed).toMatchObject({ ok: true, change: { kind: "model-allow", rowKey: "openai/gpt-6" } });
    expect(permissionRequestKindIsInstanceWide("model-allow")).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(describePermissionRequest(parties, parsed.change)).toBe(
      "Nova asks to let Arc use GPT-6 by itself for chat, although it is used only when picked and may bill per use",
    );
    expect(describePermissionRequestOutcome(parties, parsed.change, "approved")).toContain("now uses GPT-6 by itself");
  });

  it.each([
    ["in_your_plan", "Claude (Work), which is in your plan, by itself for chat"],
    ["pay_per_use", "Claude (Work) by itself for chat, which bills per use"],
    ["plan_can_cost_extra", "Claude (Work) by itself for chat, which is plan, can cost extra"],
    [undefined, "Claude (Work) by itself for chat, which may bill per use"],
  ])("says how an account put up for a kind bills (%s)", (phrase, said) => {
    const account = { profileId: "anthropic:work", provider: "anthropic", label: "Claude (Work)" };
    const change = { kind: "account-place" as const, routingKind: "chat", ...account, ...(phrase ? { phrase } : {}) };
    expect(describePermissionRequest(parties, change)).toBe(`Nova asks to let Arc use the account ${said}`);
  });

  it("leaves the bill out only on a card that states no account behind the model can add to one", () => {
    const cards = [
      { kind: "model-allow", routingKind: "chat", provider: "openai", rowKey: "openai/gpt-6", label: "GPT-6" },
      {
        kind: "model-pin",
        provider: "openai",
        model: "gpt-image-2",
        label: "GPT Image 2",
        routingKind: "image-generation",
        rowKey: "openai/gpt-image-2",
      },
      {
        kind: "model-default",
        setting: "chat-route",
        provider: "openai",
        model: "gpt-6",
        label: "openai/gpt-6",
        route: { target: "chat:agent:main:chat-1", models: ["openai/gpt-6"] },
        outsideRouting: ["openai/gpt-6"],
      },
    ];
    const question = (raw: Record<string, unknown>) => {
      const parsed = normalizePermissionRequestChange(raw);
      expect(parsed.ok).toBe(true);
      return parsed.ok ? describePermissionRequest(parties, parsed.change) : "";
    };
    for (const card of cards) {
      expect(question({ ...card, cannotBill: true })).toContain("is used only when picked");
      expect(question({ ...card, cannotBill: true })).not.toMatch(/bill/);
      expect(question(card)).toContain("is used only when picked and may bill per use");
      expect(question({ ...card, cannotBill: "yes" })).toContain("may bill per use");
    }
  });

  it("says that the account goes on too, and speaks of a bill only when its other models can add to one", () => {
    const card = {
      kind: "model-allow",
      routingKind: "chat",
      provider: "openai",
      rowKey: "openai/gpt-6",
      label: "GPT-6",
    };
    const question = (raw: Record<string, unknown>) => {
      const parsed = normalizePermissionRequestChange(raw);
      expect(parsed.ok).toBe(true);
      return parsed.ok ? describePermissionRequest(parties, parsed.change) : "";
    };
    const goesOn =
      ". This also switches the account on for chat. Arc may then use the account's other models for chat too";
    expect(question({ ...card, accountGoesOn: "can_bill" })).toBe(
      `${question(card)}${goesOn}, including any that bill`,
    );
    expect(question({ ...card, cannotBill: true, accountGoesOn: "cannot_bill" })).toBe(
      `${question({ ...card, cannotBill: true })}${goesOn}`,
    );
    expect(question(card)).not.toContain("switches the account on");
    expect(normalizePermissionRequestChange({ ...card, accountGoesOn: "yes" })).toMatchObject({ ok: false });
  });

  it("opens them with the words the page looks for, to set them under the question", () => {
    const page = new URL("../../../ui/src/components/permissions/PermissionRequestCard.tsx", import.meta.url);
    const opening = /question\.indexOf\("([^"]+)"\)/.exec(fs.readFileSync(page, "utf8"))?.[1] ?? "not found";
    expect(accountGoesOnWords("can_bill", "chat").startsWith(opening)).toBe(true);
    expect(accountGoesOnWords("cannot_bill", "making images").startsWith(opening)).toBe(true);
  });

  it("reads an account put up for a kind", () => {
    const parsed = normalizePermissionRequestChange({
      kind: "account-place",
      routingKind: "transcription",
      profileId: "openai:default",
      provider: "openai",
      label: "openai:default",
    });
    expect(parsed).toMatchObject({ ok: true, change: { kind: "account-place", profileId: "openai:default" } });
    expect(
      normalizePermissionRequestChange({ kind: "account-place", routingKind: "x", provider: "openai" }),
    ).toMatchObject({ ok: false });
  });

  it("asks for one chat's own route outside routing, in its own words", () => {
    const parsed = normalizePermissionRequestChange({
      kind: "model-default",
      setting: "chat-route",
      provider: "openai",
      model: "gpt-6",
      label: "openai/gpt-6",
      route: { target: "chat:agent:main:chat-1", models: ["openai/gpt-6"] },
      outsideRouting: ["openai/gpt-6"],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(describePermissionRequest(parties, parsed.change)).toBe(
      "Nova asks to use openai/gpt-6, which is used only when picked and may bill per use, in this chat's own route, so that it reads openai/gpt-6",
    );
  });
});

it("says where a model with a yes of its own bills: set so by the operator, or on Ollama Cloud", () => {
  const asked = (label: string, account: object) => {
    const parsed = normalizePermissionRequestChange({
      kind: "model-allow",
      routingKind: "chat",
      provider: "my-router",
      rowKey: "my-router/m",
      label,
      accounts: [{ profileId: "my-router:default", ...account }],
    });
    return parsed.ok ? describePermissionChangeAsked(parsed.change) : parsed.reason;
  };
  expect(asked("GPT-6 Luna", { label: "Shop Gateway", setAt: "2026-12-01T00:00:00.000Z" })).toBe(
    "let Arc use GPT-6 Luna by itself for chat on Shop Gateway, where it is set to Pay per use and adds to your bill",
  );
  expect(asked("GLM Cloud", { label: "My Ollama", ollamaCloud: true })).toBe(
    "let Arc use GLM Cloud by itself for chat on My Ollama, which runs it on Ollama Cloud, where it can add to your bill",
  );
});
