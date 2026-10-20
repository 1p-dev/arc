import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { SearchHit } from "@/gateway/jobsApi";

import { PublicChatBadge, SearchHitSpeakerChip } from "./SearchHitSpeaker";

const base: SearchHit = {
  id: "doc-1",
  type: "session_message",
  source_id: "agent:support:telegram:default:direct:4477:lin:3",
  title: "Refund",
  body: "I want a refund",
  session_key: "agent:support:telegram:default:direct:4477",
  message_role: "user",
};

/**
 * The Search page says who said each chat hit (audit item A3): the runtime's
 * speaker, drawn as text, in the warning tone for a stranger's words, with a
 * mark on a public sandboxed agent's chat. It renders stranger text (audit
 * item C17), so the label must never become markup.
 */
describe("the Search page's speaker chip", () => {
  it("names a visitor in the warning tone and marks the public chat", () => {
    const hit: SearchHit = {
      ...base,
      public_chat: true,
      speaker: { kind: "visitor", label: "visitor via telegram 4477", agent_id: "support", untrusted: true },
    };
    render(
      <>
        <SearchHitSpeakerChip hit={hit} />
        <PublicChatBadge hit={hit} />
      </>,
    );
    const chip = screen.getByText("visitor via telegram 4477");
    expect(chip.dataset.speakerKind).toBe("visitor");
    expect(chip.className).toContain("text-warning");
    expect(screen.getByText("Public chat")).toBeTruthy();
  });

  it("names the operator plainly and leaves an ordinary chat unmarked", () => {
    const hit: SearchHit = {
      ...base,
      session_key: "agent:main:aa:1",
      public_chat: false,
      speaker: { kind: "operator", label: "operator", agent_id: "main", untrusted: false },
    };
    const { container } = render(
      <>
        <SearchHitSpeakerChip hit={hit} />
        <PublicChatBadge hit={hit} />
      </>,
    );
    expect(screen.getByText("operator").className).not.toContain("text-warning");
    expect(container.textContent).not.toContain("Public chat");
  });

  it("falls back to the raw role from a runtime that sends no speaker", () => {
    render(<SearchHitSpeakerChip hit={base} />);
    expect(screen.getByText("user")).toBeTruthy();
  });

  it("draws a label as text, never as markup", () => {
    const hostile = '<img src=x onerror="alert(1)">';
    const { container } = render(
      <SearchHitSpeakerChip
        hit={{ ...base, speaker: { kind: "visitor", label: hostile, agent_id: "support", untrusted: true } }}
      />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe(hostile);
  });
});
