import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

// The join request card (private-repo/1p/plans/shared-documents/ D6, findings 14 and 20):
// who asks to join which share, from which host, with no picture before
// approval; Approve and No answer through the person-only RPC.

const mocks = vi.hoisted(() => ({
  request: vi.fn(async (_method: string, _params?: Record<string, unknown>) => ({
    ok: true,
    payload: { ok: true, request: { requestId: "req-1", shareId: "s", state: "approved" } } as unknown,
  })),
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ request: mocks.request }) }));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

function entry(data: Record<string, unknown> = {}) {
  return {
    source: "share-request",
    event: "requested",
    requestId: "req-1",
    shareId: "11111111-1111-4111-8111-111111111111",
    shareName: "Lease",
    asker: {
      displayName: "Sam",
      installation: "Sam's Player One",
      agentName: "Orbit",
      host: "sam.example",
      keyFingerprint: "abcd efgh ijkl mnop",
      claimedSender: null,
      avatarUrl: null,
    },
    requestedAt: Date.now(),
    expiresAt: null,
    cardOnly: true,
    ...data,
  };
}

function card(data: Record<string, unknown> = {}) {
  return render(
    <MemoryRouter>
      <SystemNoticeCard system={{ type: "share-request", severity: "info", data: entry(data) }} text="ignored" />
    </MemoryRouter>,
  );
}

afterEach(() => {
  mocks.request.mockClear();
});

describe("the join request card", () => {
  it("says who asks to join which share and draws their host", () => {
    const { container } = card();
    expect(container.textContent).toContain("Sam (Sam's Player One) asks to join Lease");
    expect(container.querySelector("[data-share-request-host]")?.textContent).toContain("sam.example");
  });

  it("draws the asker's host with its port whole, never clipped (Fable review, LAN-2)", () => {
    const { container } = card({ asker: { ...entry().asker, host: "sam.example:5001" } });
    const host = container.querySelector("[data-share-request-host] bdi");
    expect(host?.textContent).toBe("sam.example:5001");
    expect(host?.className).not.toContain("truncate");
  });

  it("draws no picture before approval", () => {
    const { container } = card({ asker: { ...entry().asker, avatarUrl: "/avatars/sam.png" } });
    expect(container.querySelector("img")).toBeNull();
  });

  it("Approve answers through shares.requests.answer with approve, and the card becomes one line", async () => {
    const { container } = card();
    fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
    await waitFor(() => expect(container.querySelector('[data-share-request-state="approved"]')).toBeTruthy());
    expect(container.textContent).toContain("You approved Sam (Sam's Player One) to join Lease.");
    expect(mocks.request).toHaveBeenCalledWith("shares.requests.answer", { requestId: "req-1", answer: "approve" });
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
  });

  it("No refuses and changes nothing else", async () => {
    const { container } = card();
    fireEvent.click(screen.getByRole("button", { name: /^No$/ }));
    await waitFor(() => expect(container.querySelector('[data-share-request-state="denied"]')).toBeTruthy());
    expect(container.textContent).toContain("You turned down the request from Sam (Sam's Player One) to join Lease.");
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(mocks.request).toHaveBeenCalledWith("shares.requests.answer", { requestId: "req-1", answer: "refuse" });
  });

  it("an expired request says in a sentence that it expired unanswered, and offers no buttons", () => {
    const { container } = card({ event: "expired" });
    expect(container.textContent).toContain("The request from Sam (Sam's Player One) to join Lease expired before anyone answered it.");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("a request past its expiry says it expired even before the entry says so", () => {
    const { container } = card({ expiresAt: Date.now() - 1 });
    expect(container.textContent).toContain("The request from Sam (Sam's Player One) to join Lease expired before anyone answered it.");
  });

  it("roster_full is said in words and the card stays pending", async () => {
    mocks.request.mockResolvedValueOnce({ ok: true, payload: { ok: false, code: "roster_full", message: "RAW" } });
    const { container } = card();
    fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("50 members"));
    expect(container.querySelector('[data-share-request-state="pending"]')).toBeTruthy();
    expect(container.textContent).not.toContain("RAW");
    expect(container.textContent).not.toContain("roster_full");
  });

  it("a refusal reason is said in words, never the raw token", async () => {
    mocks.request.mockResolvedValueOnce({ ok: true, payload: { ok: false, code: "request_answered", message: "x" } });
    card();
    fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("That request was already answered."));
  });

  it("the forwarded claim is labelled as their claim", () => {
    const { container } = card({ asker: { ...entry().asker, claimedSender: "Felix" } });
    expect(container.querySelector("[data-share-claimed-sender]")?.textContent).toBe(
      "Says the link came from Felix (their claim)",
    );
  });

  it.each([
    ["no request id", { requestId: undefined }],
    ["a number id", { requestId: 42 }],
    ["an empty id", { requestId: "" }],
  ])("a card with %s offers no buttons", (_label, data) => {
    card(data);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("an id with path characters travels only as RPC data", async () => {
    card({ requestId: "../x?y=1" });
    fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
    await waitFor(() => expect(mocks.request).toHaveBeenCalled());
    expect(mocks.request).toHaveBeenCalledWith("shares.requests.answer", { requestId: "../x?y=1", answer: "approve" });
  });
});

describe("the share notice and the wake in the transcript", () => {
  function notice(data: Record<string, unknown>, text = "the runtime's text, for the model") {
    render(
      <MemoryRouter>
        <SystemNoticeCard system={{ type: "share-notice", severity: "info", data: { source: "share-notice", ...data } }} text={text} />
      </MemoryRouter>,
    );
    return screen.getByRole("status").textContent ?? "";
  }

  it("a share notice reads as a sentence from its data, never the runtime's ids (operator, 2026-10-27)", () => {
    const line = notice(
      {
        event: "share-created",
        shareId: "2a37cd59-4ef4-4974-a890-12a7300e8876",
        shareName: "Project files",
        by: "operator",
        documents: [{ filename: "brief.pdf" }, { filename: "contributor.pdf" }, { filename: "shareholders.pdf" }],
      },
      'This chat shared files: share "Project files" (id 2a37cd59-4ef4-4974-a890-12a7300e8876); by operator.',
    );
    expect(line).toBe("You shared brief.pdf, contributor.pdf and shareholders.pdf as Project files.");
    expect(line).not.toContain("2a37cd59");
  });

  it("names the member and who acted, and adds the runtime's reason as its own sentence", () => {
    const member = { participantId: "p", displayName: "Sam", installation: "sam.example", agentName: "Orbit" };
    expect(notice({ event: "member-joined", shareName: "Lease", by: "system", member })).toBe("Sam (sam.example) joined Lease.");
    cleanup();
    expect(notice({ event: "member-approved", shareName: "Lease", by: "operator", member, reason: "their instance has not been reached yet" })).toBe(
      "You approved Sam (sam.example) to join Lease. Their instance has not been reached yet.",
    );
    cleanup();
    expect(notice({ event: "share-ended", shareName: "Lease", by: "owner" })).toBe("The owner ended Lease.");
    cleanup();
    expect(notice({ event: "asked", shareName: "", by: "operator" })).toBe("You asked to join a share. Waiting for the owner to answer.");
  });

  it("an event this browser does not know shows the runtime's text", () => {
    expect(notice({ event: "something-new", shareName: "Lease", by: "system" }, "Something new happened to Lease.")).toBe(
      "Something new happened to Lease.",
    );
  });

  it("share-wake draws nothing", () => {
    const { container } = render(
      <MemoryRouter>
        <SystemNoticeCard system={{ type: "share-wake", severity: "info", data: { reason: "wake_now" } }} text="wake" />
      </MemoryRouter>,
    );
    expect(container.textContent).toBe("");
  });
});

describe("a request that expires a month out", () => {
  it("stays open with Approve and No, since a timer that long would fire at once (mai, 2026-10-27)", async () => {
    card({ expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByText(/expired before anyone answered/)).toBeNull();
    expect(screen.getByRole("button", { name: /Approve/ })).toBeTruthy();
  });
});
