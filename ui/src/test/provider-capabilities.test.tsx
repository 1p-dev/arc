/**
 * What a provider or an account can do, as one list in the Add an account
 * dialog's group words (Frank, 2026-11-15: "the provider modal should show
 * capabilities too (chat, decisions etc)", then "put at bottom, not on the
 * first area"). The list is the runtime's kinds folded into the groups, in the
 * groups' order, and it closes each surface it is on: the card, the connect
 * step's "About" panel and the account's details.
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/gateway/jobsApi", () => ({
  useProviderUsage: () => ({ data: undefined, loading: false, refreshing: false, error: null, refetch: () => {} }),
}));

vi.mock("@/components/ProviderLogo", () => ({
  ProviderLogo: ({ name }: { name: string }) => <span>{name} logo</span>,
}));

import { ConnectAside } from "@/components/add-account/ConnectAside";
import { ProviderChoiceCard } from "@/components/add-account/ProviderChoiceCard";
import type { ProviderChoice } from "@/components/add-account/catalogue";
import { ProviderDetailModal } from "@/components/ProviderDetailModal";
import { capabilitiesOf } from "@/lib/provider-groups";

const chips = (root: Element) =>
  [...root.querySelectorAll("[data-capability]")].map((chip) => chip.textContent);

describe("capabilitiesOf", () => {
  it("names the groups in the groups' order, whatever order the kinds come in, with the kinds behind each", () => {
    expect(
      capabilitiesOf(["embedding", "spoken-replies", "web-search", "image-generation", "transcription", "judgement", "chat"]),
    ).toEqual([
      { id: "chat", label: "Chat", kinds: ["chat"] },
      { id: "decisions", label: "Decisions", kinds: ["judgement"] },
      { id: "images", label: "Images", kinds: ["image-generation"] },
      { id: "voice", label: "Voice", kinds: ["transcription", "spoken-replies"] },
      { id: "search", label: "Web search", kinds: ["web-search"] },
      { id: "embeddings", label: "Memory search", kinds: ["embedding"] },
    ]);
  });

  it("does not call describing images an image capability: chat models do that", () => {
    expect(capabilitiesOf(["chat", "image-description", "pdf-reading"]).map((capability) => capability.label)).toEqual([
      "Chat",
    ]);
  });
});

const CHOICE: ProviderChoice = {
  id: "openai-api",
  name: "OpenAI API key",
  description: "Direct API access, billed per use",
  logo: { providerId: "openai", colorClass: "" },
  method: "key",
  serves: ["chat", "judgement", "transcription", "spoken-replies", "web-search"],
  phrase: "pay_per_use",
  groups: ["chat", "decisions", "voice", "search"],
};

describe("where the list goes", () => {
  it("closes the card, under how it connects and bills, and a screen reader hears it named", () => {
    render(<ProviderChoiceCard choice={CHOICE} connected={0} recommended={false} onPick={() => {}} />);
    const card = screen.getByRole("button", { name: "OpenAI API key" });
    const list = card.querySelector("[data-provider-capabilities]") as HTMLElement;
    expect(chips(list)).toEqual(["Chat", "Decisions", "Voice", "Web search"]);
    expect(list.parentElement?.lastElementChild).toBe(list);
    // Last in the description, the words apart (jsdom puts a space before each spoken comma).
    expect(card).toHaveAccessibleDescription(/Pay per use What it can do: Chat ?, Decisions ?, Voice ?, Web search$/);
    // The kinds behind a group are in its title.
    expect(list.querySelector('[data-capability="voice"]')).toHaveAttribute("title", "Transcription and spoken replies");
    expect(list.querySelector('[data-capability="chat"]')).not.toHaveAttribute("title");
  });

  it("shows nothing on a card the runtime said nothing about", () => {
    render(
      <ProviderChoiceCard choice={{ ...CHOICE, serves: [], groups: [] }} connected={0} recommended={false} onPick={() => {}} />,
    );
    expect(document.querySelector("[data-provider-capabilities]")).toBeNull();
  });

  it("is the last row of the connect step's About panel", () => {
    render(
      <ConnectAside
        name="OpenAI"
        serves={CHOICE.serves}
        phrase="pay_per_use"
        notes={{ termsNote: "API terms apply." }}
        links={{ pricing: "https://openai.com/api/pricing" }}
      />,
    );
    const rows = document.querySelector("[data-connect-aside] > div") as HTMLElement;
    const last = rows.lastElementChild as HTMLElement;
    expect(last).toHaveTextContent(/^What it can do/);
    expect(chips(last)).toEqual(["Chat", "Decisions", "Voice", "Web search"]);
  });

  it("closes the account details' left column, from the account's Used for answer", () => {
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="openai-codex"
        title="ChatGPT"
        account={{ provider: "openai-codex", profileId: "openai-codex:plus", profileSource: "oauth", fetchedAt: 1 }}
        uses={[
          { kind: "chat", phrase: "in_your_plan" },
          { kind: "pdf-reading", phrase: "in_your_plan" },
          { kind: "image-generation", phrase: "plan_can_cost_extra" },
        ]}
      />,
    );
    const column = document.querySelector('[data-provider-detail-column="use"]') as HTMLElement;
    const last = column.lastElementChild as HTMLElement;
    expect(last).toHaveTextContent(/^What it can do/);
    expect(chips(last)).toEqual(["Chat", "Images"]);
  });

  it("says nothing on the details without a Used for answer", () => {
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="openai"
        title="OpenAI"
        credential={{ authType: "API key", keyPreview: "sk-...abcd" }}
        catalogueAccount={{ billingNote: "Billed per token." }}
      />,
    );
    expect(screen.queryByText("What it can do")).not.toBeInTheDocument();
  });
});
