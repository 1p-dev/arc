import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import {
  PERMISSION_REQUEST_CHANGED_EVENT,
  usePendingPermissionRequests,
  type PermissionRequestSummary,
} from "@/gateway/permissionRequests";
import {
  PermissionRequestNoticeCard,
  PinnedPermissionsContext,
} from "@/components/permissions/PermissionRequestCard";
import { WaitingPermissionCards } from "@/components/permissions/WaitingPermissionCards";

const CHAT = "agent:mai:main";
const OTHER_CHAT = "agent:mai:other";

type GatewayReply = { ok: boolean; payload?: unknown; error?: { message?: string } };

function makeRequest(id: string, overrides: Partial<PermissionRequestSummary> = {}): PermissionRequestSummary {
  const now = Date.now();
  return {
    id,
    status: "pending",
    requesterId: "main",
    requesterName: "Mai",
    targetId: "scout",
    targetName: "Scout",
    question: `Mai asks to let Scout use Everything (${id})`,
    asked: `let Scout use Everything (${id})`,
    change: { kind: "mode", mode: "everything" },
    reason: "Scout is building the booking page and needs to install its tools",
    sessionKey: CHAT,
    createdAtMs: now - 10_000,
    expiresAtMs: now + 1_800_000,
    ...overrides,
  };
}

function makeGateway(initialPending: PermissionRequestSummary[] = []) {
  let pending = [...initialPending];
  const eventHandlers = new Map<string, Set<(payload: unknown) => void>>();
  const statusHandlers = new Set<(status: string) => void>();
  const request = vi.fn<(method: string, params?: unknown) => Promise<GatewayReply>>(async (method, params) => {
    if (method === "permission.request.list") {
      return { ok: true, payload: { requests: pending } };
    }
    if (method === "permission.request.resolve") {
      const p = (params ?? {}) as { id?: string; decision?: "approve" | "deny" };
      pending = pending.filter((entry) => entry.id !== p.id);
      return {
        ok: true,
        payload: {
          request: {
            id: p.id,
            status: p.decision === "approve" ? "approved" : "denied",
          },
        },
      };
    }
    return { ok: true, payload: {} };
  });
  const gateway = {
    status: "connected",
    request,
    on: (event: string, handler: (payload: unknown) => void) => {
      let set = eventHandlers.get(event);
      if (!set) {
        set = new Set();
        eventHandlers.set(event, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
      };
    },
    onStatus: (handler: (status: string) => void) => {
      statusHandlers.add(handler);
      return () => {
        statusHandlers.delete(handler);
      };
    },
  };
  const emit = (event: string, payload: unknown) =>
    act(() => {
      for (const handler of eventHandlers.get(event) ?? []) handler(payload);
    });
  const setPending = (next: PermissionRequestSummary[]) => {
    pending = [...next];
  };
  const emitReconnect = () =>
    act(() => {
      for (const handler of statusHandlers) handler("connected");
    });
  return { gateway, request, emit, setPending, emitReconnect };
}

function Harness({
  sessionKey = CHAT,
  transcriptCard,
  withComposer = false,
}: {
  sessionKey?: string;
  transcriptCard?: PermissionRequestSummary;
  withComposer?: boolean;
}) {
  const { waiting, pinned, markResolved } = usePendingPermissionRequests(sessionKey);
  const [draft, setDraft] = useState("Still typing a reply");
  return (
    <PinnedPermissionsContext.Provider value={pinned}>
      <div>
        {transcriptCard ? (
          <div data-transcript-slot>
            <PermissionRequestNoticeCard
              system={{
                data: {
                  source: "permission-request",
                  event: "requested",
                  requestId: transcriptCard.id,
                  requesterId: transcriptCard.requesterId,
                  requesterName: transcriptCard.requesterName,
                  targetId: transcriptCard.targetId,
                  targetName: transcriptCard.targetName,
                  question: transcriptCard.question,
                  asked: transcriptCard.asked,
                  reason: transcriptCard.reason,
                  change: transcriptCard.change,
                  expiresAtMs: transcriptCard.expiresAtMs,
                },
              }}
            />
          </div>
        ) : null}
        <WaitingPermissionCards waiting={waiting} onResolved={markResolved} />
        {withComposer ? (
          <textarea
            aria-label="Message box"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
        ) : null}
      </div>
    </PinnedPermissionsContext.Provider>
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe("WaitingPermissionCards", () => {
  it("loads waiting cards on mount and after reconnect (reload / restart), ignoring other chats", async () => {
    const req1 = makeRequest("req-1");
    const other = makeRequest("req-other", { sessionKey: OTHER_CHAT });
    const { gateway, request, setPending, emitReconnect } = makeGateway([req1, other]);

    render(
      <GatewayContext.Provider value={gateway as never}>
        <MemoryRouter>
          <Harness />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    await waitFor(() => expect(screen.getByText(req1.question)).toBeTruthy());
    expect(request).toHaveBeenCalledWith("permission.request.list", { status: "pending" });
    expect(screen.queryByText(other.question)).toBeNull();

    // After a gateway restart/reconnect, newly listed waiting cards appear and resolved ones disappear.
    const req2 = makeRequest("req-2");
    setPending([req2]);
    emitReconnect();
    await waitFor(() => expect(screen.getByText(req2.question)).toBeTruthy());
    expect(screen.queryByText(req1.question)).toBeNull();
  });

  it("shows the oldest card open and folds the second into an Also waiting line that opens on press", async () => {
    const now = Date.now();
    const older = makeRequest("req-older", {
      createdAtMs: now - 60_000,
      question: "Mai asks to let Scout use Everything",
    });
    const newer = makeRequest("req-newer", {
      createdAtMs: now - 10_000,
      question: "Mai asks to add Evening classes to Studio's accounts",
    });
    const { gateway } = makeGateway([newer, older]);

    render(
      <GatewayContext.Provider value={gateway as never}>
        <MemoryRouter>
          <Harness />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    await waitFor(() => expect(document.querySelector('[data-waiting-permission="req-older"]')).not.toBeNull());
    const folded = document.querySelector('[data-waiting-permission-folded="req-newer"]') as HTMLButtonElement | null;
    expect(folded).not.toBeNull();
    expect(folded?.textContent).toContain("Also waiting:");
    expect(folded?.textContent).toContain("Mai asks to add Evening classes");

    fireEvent.click(folded!);
    expect(document.querySelector('[data-waiting-permission="req-newer"]')).not.toBeNull();
    expect(document.querySelector('[data-waiting-permission-folded="req-older"]')).not.toBeNull();
  });

  it("caps a pinned tall card at 38vh with internal scroll while keeping Approve and No outside the scroll body", async () => {
    const req = makeRequest("req-tall");
    const { gateway } = makeGateway([req]);

    render(
      <GatewayContext.Provider value={gateway as never}>
        <MemoryRouter>
          <Harness />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    await waitFor(() => expect(document.querySelector('[data-waiting-permission="req-tall"]')).not.toBeNull());
    const card = document.querySelector('[data-permission-request-pinned="true"]');
    expect(card).not.toBeNull();
    expect(card?.className).toContain("max-h-[38dvh]");
    const scrollBody = card?.querySelector("[data-permission-request-scroll-body]");
    const actions = card?.querySelector("[data-permission-request-actions]");
    expect(scrollBody).not.toBeNull();
    expect(actions).not.toBeNull();
    expect(scrollBody?.contains(actions as Node)).toBe(false);
    expect(actions?.textContent).toContain("Approve");
    expect(actions?.textContent).toContain("No");
  });

  it("hides the duplicate transcript copy while waiting, and restores its answered/expired line once settled or timed out", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-12-27T17:00:00Z");
    vi.setSystemTime(now);

    const req = makeRequest("req-dedupe", { createdAtMs: now, expiresAtMs: now + 60_000 });
    const { gateway, emit } = makeGateway([req]);

    render(
      <GatewayContext.Provider value={gateway as never}>
        <MemoryRouter>
          <Harness transcriptCard={req} />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    // Shown once above the composer, NOT drawn a second time inside the transcript.
    expect(document.querySelectorAll('[data-permission-request-state="requested"]')).toHaveLength(1);
    expect(document.querySelector("[data-transcript-slot]")?.textContent?.trim()).toBe("");

    // Answering via live broadcast removes the pinned card and leaves its answered line in the transcript.
    emit(PERMISSION_REQUEST_CHANGED_EVENT, {
      event: "approved",
      id: req.id,
      status: "approved",
      sessionKey: CHAT,
      resolvedAtMs: now + 5_000,
    });
    expect(document.querySelector("[data-waiting-permission-cards]")).toBeNull();
    expect(document.querySelector("[data-transcript-slot]")?.textContent).toContain("Approved:");
  });

  it("keeps the transcript line as Approved even after expiresAtMs passes if the settled entry has not landed yet", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-12-27T17:00:00Z");
    vi.setSystemTime(now);

    const req = makeRequest("req-approved-past-expiry", { createdAtMs: now, expiresAtMs: now + 30_000 });
    const { gateway } = makeGateway([req]);

    render(
      <GatewayContext.Provider value={gateway as never}>
        <MemoryRouter>
          <Harness transcriptCard={req} />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    // Approve on the pinned card above the composer.
    fireEvent.click(screen.getByRole("button", { name: /Approve/ }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.querySelector("[data-waiting-permission-cards]")).toBeNull();
    expect(document.querySelector("[data-transcript-slot]")?.textContent).toContain("Approved:");

    // Advance past expiresAtMs while the transcript entry still carries event: "requested".
    await act(async () => {
      vi.advanceTimersByTime(35_000);
    });
    const transcriptText = document.querySelector("[data-transcript-slot]")?.textContent ?? "";
    expect(transcriptText).toContain("Approved:");
    expect(transcriptText).not.toContain("Nobody answered");
  });

  it("disappears by itself when its expiry time passes and leaves Nobody answered in the chat", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-12-27T17:00:00Z");
    vi.setSystemTime(now);

    const req = makeRequest("req-exp", { createdAtMs: now, expiresAtMs: now + 30_000 });
    const { gateway } = makeGateway([req]);

    render(
      <GatewayContext.Provider value={gateway as never}>
        <MemoryRouter>
          <Harness transcriptCard={req} />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(document.querySelector('[data-waiting-permission="req-exp"]')).not.toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(30_001);
    });
    expect(document.querySelector("[data-waiting-permission-cards]")).toBeNull();
    expect(document.querySelector("[data-transcript-slot]")?.textContent).toContain("Nobody answered:");
  });

  it("never steals focus or cursor position from the message box when a card arrives while typing", async () => {
    const { gateway, emit } = makeGateway([]);

    render(
      <GatewayContext.Provider value={gateway as never}>
        <MemoryRouter>
          <Harness withComposer />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    const box = screen.getByLabelText("Message box") as HTMLTextAreaElement;
    box.focus();
    box.setSelectionRange(5, 5);
    expect(document.activeElement).toBe(box);

    emit(PERMISSION_REQUEST_CHANGED_EVENT, {
      event: "requested",
      id: "req-mid-type",
      request: makeRequest("req-mid-type"),
    });

    expect(document.querySelector('[data-waiting-permission="req-mid-type"]')).not.toBeNull();
    expect(document.activeElement).toBe(box);
    expect(box.selectionStart).toBe(5);
    expect(box.selectionEnd).toBe(5);
  });

  it("removes the pinned card at once when withdrawn and keeps the transcript line as Withdrawn past expiry", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-12-30T00:00:00Z");
    vi.setSystemTime(now);

    const req = makeRequest("req-withdrawn", { createdAtMs: now, expiresAtMs: now + 30_000 });
    const { gateway, emit } = makeGateway([req]);

    render(
      <GatewayContext.Provider value={gateway as never}>
        <MemoryRouter>
          <Harness transcriptCard={req} />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(document.querySelector('[data-waiting-permission="req-withdrawn"]')).not.toBeNull();

    emit(PERMISSION_REQUEST_CHANGED_EVENT, {
      event: "withdrawn",
      id: req.id,
      status: "withdrawn",
      sessionKey: CHAT,
      resolvedAtMs: now + 5_000,
    });

    expect(document.querySelector("[data-waiting-permission-cards]")).toBeNull();
    const line = document.querySelector('[data-permission-request-state="withdrawn"]');
    expect(line).not.toBeNull();
    expect(line?.textContent).toContain("Withdrawn:");
    expect(line?.textContent).toContain(req.asked);

    await act(async () => {
      vi.advanceTimersByTime(35_000);
    });
    expect(document.querySelector('[data-permission-request-state="withdrawn"]')?.textContent).toContain("Withdrawn:");
    expect(document.querySelector('[data-permission-request-state="expired"]')).toBeNull();
  });

  it("renders a persisted withdrawn transcript entry as Withdrawn with no decision buttons", () => {
    const req = makeRequest("req-persisted-withdrawn");
    const { gateway } = makeGateway([]);

    render(
      <GatewayContext.Provider value={gateway as never}>
        <MemoryRouter>
          <PermissionRequestNoticeCard
            system={{
              data: {
                source: "permission-request",
                event: "withdrawn",
                requestId: req.id,
                requesterId: req.requesterId,
                requesterName: req.requesterName,
                targetId: req.targetId,
                targetName: req.targetName,
                question: req.question,
                asked: req.asked,
                change: req.change,
                expiresAtMs: req.expiresAtMs,
              },
            }}
          />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    const line = document.querySelector('[data-permission-request-state="withdrawn"]');
    expect(line?.textContent).toContain("Withdrawn:");
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /No/ })).toBeNull();
  });
});
