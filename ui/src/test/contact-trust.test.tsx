/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useMemo } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [{ id: "main", name: "Ada" }] }));

import { ContactTrustSection, useContactTrustDraft } from "@/components/contacts/ContactTrustSection";
import type { ContactTrustState } from "@/gateway/contactTrustApi";
import { answersTrustedContact, trustedContactWords } from "@/lib/trusted-contact-message";

const OFF: ContactTrustState = {
  contactId: "contact_robin",
  trusted: false,
  available: true,
  chats: [{ sessionKey: "agent:main:aa:one", agentId: "main", title: null }],
};

function Card({ request, contactId }: { request: ReturnType<typeof vi.fn>; contactId?: string }) {
  // One gateway for the life of the page, as the real one is.
  const gateway = useMemo(() => ({ request }), [request]);
  const draft = useContactTrustDraft(gateway as never, contactId, "channels");
  return (
    <>
      <ContactTrustSection name="Robin" draft={draft} />
      <output>{draft.dirty ? "changed" : "unchanged"}</output>
    </>
  );
}

function show(state: ContactTrustState | "refused") {
  const request = vi.fn(async () =>
    state === "refused" ? { ok: false, payload: { error: "owner_only" } } : { ok: true, payload: state },
  );
  render(<Card request={request} contactId="contact_robin" />);
  return request;
}

afterEach(cleanup);

describe("the Trusted switch on a contact card", () => {
  it("is off with one line, and turns on as a draft that asks for a chat", async () => {
    show(OFF);
    const toggle = await screen.findByRole("switch", { name: "Trusted" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText("Robin is treated like anyone outside.")).toBeTruthy();
    expect(screen.queryByText("Messages reach")).toBeNull();

    fireEvent.click(toggle);
    expect(screen.getByText(/Robin can send you messages/)).toBeTruthy();
    expect(screen.getByText("Choose one of your chats")).toBeTruthy();
    expect(screen.getByText("changed")).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.getByText("unchanged")).toBeTruthy();
  });

  it("shows the chat their messages reach", async () => {
    show({ ...OFF, trusted: true, messageSessionKey: "agent:main:aa:one" });
    expect(await screen.findByText("Untitled chat (Ada)")).toBeTruthy();
    expect(screen.getByText("unchanged")).toBeTruthy();
  });

  it("shows the chat chosen beforehand by its own title", async () => {
    const planning = { sessionKey: "agent:main:aa:one", agentId: "main", title: "Planning" };
    const older = { sessionKey: "agent:main:aa:two", agentId: "main", title: "Older" };
    show({ ...OFF, chats: [older, planning], suggestedSessionKey: planning.sessionKey });
    fireEvent.click(await screen.findByRole("switch", { name: "Trusted" }));
    expect(screen.getByText("Planning (Ada)")).toBeTruthy();
  });

  it("is locked until the card has a verified Telegram", async () => {
    show({ ...OFF, available: false });
    const toggle = await screen.findByRole("switch", { name: "Trusted" });
    expect((toggle as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/add their Telegram number below, verify it and save/)).toBeTruthy();
  });

  it("is not drawn for a connection that may not read it, nor asked for on a card without one", async () => {
    const refused = show("refused");
    await waitFor(() => expect(refused).toHaveBeenCalled());
    expect(screen.queryByRole("switch")).toBeNull();
    cleanup();
    const request = vi.fn();
    render(<Card request={request} />);
    expect(request).not.toHaveBeenCalled();
  });
});

describe("a trusted contact's message in the chat", () => {
  const fenced = (words: string) =>
    `SECURITY NOTICE: ...\n\n\n<<<EXTERNAL_UNTRUSTED_CONTENT id="0123456789abcdef">>>\nSource: A chat\nFrom: Robin\n---\n${words}\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="0123456789abcdef">>>`;

  it("shows their words without the fence", () => {
    expect(trustedContactWords(fenced("Hello\n---\nthere"))).toBe("Hello\n---\nthere");
    expect(trustedContactWords("plain")).toBe("plain");
  });

  it("marks the replies to it, and no others", () => {
    const row = (id: string, role: string, teamChat?: object) => ({ id, role, metadata: { custom: { teamChat } } });
    const thread = [
      row("u1", "user"),
      row("a1", "assistant"),
      row("u2", "user", { direction: "incoming", fromContact: { id: "contact_robin", name: "Robin" } }),
      row("a2", "assistant"),
      row("u3", "user", { direction: "outgoing" }),
      row("a3", "assistant"),
      row("u4", "user"),
      row("a4", "assistant"),
    ];
    expect(["a1", "a2", "a3", "a4"].map((id) => answersTrustedContact(thread, id))).toEqual([false, true, true, false]);
  });
});
