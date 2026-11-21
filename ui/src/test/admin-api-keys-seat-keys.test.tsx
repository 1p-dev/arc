/** @vitest-environment jsdom */

import { render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Admin > API keys shows the machine seat keys an older build let agents make
 * in a section of their own, only while there is one: each with its machine,
 * its holder and why it ended, and never among the operator's own model keys.
 * There is no switch for them any more: agents no longer make them.
 */

const state = vi.hoisted(() => ({
  keys: [] as Array<Record<string, unknown>>,
  calls: [] as Array<[string, Record<string, unknown> | undefined]>,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({
    request: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      state.calls.push([method, params]);
      if (method === "apikeys.list") return { ok: true, payload: { keys: state.keys } };
      return { ok: true, payload: {} };
    }),
    on: () => () => undefined,
  }),
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/gateway/jobsApi", () => ({
  useApiKeyUsage: () => ({ data: null, loading: false, error: null, refetch: vi.fn() }),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: () => undefined }));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));

import ApiKeys from "@/pages/ApiKeys";
import { SEAT_KEYS_RETIRED_SENTENCE, seatKeyEndLabel } from "@/lib/seatKeys";

const HOUR = 3_600_000;

function key(overrides: Record<string, unknown> = {}) {
  return {
    id: "ak_app",
    name: "Partner app",
    keyPrefix: "ek_abc123",
    scopes: ["completions"],
    createdAt: Date.now() - HOUR,
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
    useCount: 0,
    contactId: null,
    ...overrides,
  };
}

function seatKey(overrides: Record<string, unknown> = {}, seat: Record<string, unknown> = {}) {
  return key({
    id: "ak_seat",
    name: "Seat key: runner-host, for agent:main:subagent:lead",
    expiresAt: Date.now() + 23 * HOUR,
    seat: {
      resource: "machine:runner-host",
      machine: "runner-host",
      claimId: "claim-1",
      sessionKey: "agent:main:subagent:lead",
      agentId: "main",
      division: "team-a",
      task: "task-7",
      ...seat,
    },
    ...overrides,
  });
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/admin/api-keys"]}>
      <ApiKeys />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  state.keys = [];
  state.calls = [];
});

describe("seat keys on the API keys page", () => {
  it("lists a seat key with its machine, holder, division and task in its own section, not among the model keys", async () => {
    state.keys = [key(), seatKey()];
    const { container } = renderPage();
    const row = await waitFor(() => {
      const found = container.querySelector('[data-seat-key-id="ak_seat"]');
      if (!found) throw new Error("no seat key row yet");
      return found as HTMLElement;
    });
    expect(within(row).getByText("runner-host")).toBeTruthy();
    expect(row.textContent).toContain("main · subagent:lead");
    expect(row.textContent).toContain("division team-a");
    expect(row.textContent).toContain("task task-7");
    expect(row.textContent).toContain("expires");
    expect(container.querySelector('[data-key-id="ak_seat"]')).toBeNull();
    expect(container.querySelector('[data-key-id="ak_app"]')).not.toBeNull();
    expect(within(row).getByRole("button", { name: "Revoke the seat key for runner-host" })).toBeTruthy();
  });

  it("shows why an ended seat key stopped, and offers no revoke for it", async () => {
    state.keys = [seatKey({}, { endedAt: Date.now() - 1000, endReason: "halted" })];
    const { container } = renderPage();
    const row = await waitFor(() => {
      const found = container.querySelector('[data-seat-key-id="ak_seat"]');
      if (!found) throw new Error("no seat key row yet");
      return found as HTMLElement;
    });
    expect(row.textContent).toContain(seatKeyEndLabel("halted"));
    expect(within(row).queryByRole("button")).toBeNull();
  });

  it("shows a key the runtime retired as retired, and says in a sentence that none of these keys works", async () => {
    state.keys = [seatKey({}, { endedAt: Date.now() - 1000, endReason: "retired" })];
    const { container } = renderPage();
    const row = await waitFor(() => {
      const found = container.querySelector('[data-seat-key-id="ak_seat"]');
      if (!found) throw new Error("no seat key row yet");
      return found as HTMLElement;
    });
    expect(seatKeyEndLabel("retired")).toBe("retired");
    expect(row.textContent?.toLowerCase()).toContain("retired");
    expect(screen.getByText(SEAT_KEYS_RETIRED_SENTENCE)).toBeTruthy();
    expect(screen.queryByRole("switch", { name: /seat keys/i })).toBeNull();
  });

  it("has no seat key section, and no switch, when there is no seat key to list", async () => {
    state.keys = [key()];
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelector('[data-key-id="ak_app"]')).not.toBeNull());
    expect(screen.queryByTestId("seat-keys-header")).toBeNull();
    expect(screen.queryByRole("switch", { name: /seat keys/i })).toBeNull();
    expect(state.calls.map(([method]) => method)).not.toContain("apikeys.setSeatKeys");
  });

  it("reads an unknown end reason as plain ended", () => {
    expect(seatKeyEndLabel("something-new")).toBe("ended");
    expect(seatKeyEndLabel(undefined)).toBe("ended");
  });
});
