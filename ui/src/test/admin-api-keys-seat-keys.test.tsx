/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Admin > API keys shows the seat keys agents had made in a section of their
 * own, beside the operator's switch that allows them: each with its machine,
 * its holder and its expiry, revocable, and never among the operator's own
 * model keys. The switch says in a sentence what it allows and writes through
 * `apikeys.setSeatKeys`.
 */

const state = vi.hoisted(() => ({
  keys: [] as Array<Record<string, unknown>>,
  enabled: false,
  calls: [] as Array<[string, Record<string, unknown> | undefined]>,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({
    request: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      state.calls.push([method, params]);
      if (method === "apikeys.list") return { ok: true, payload: { keys: state.keys, seatKeys: { enabled: state.enabled } } };
      if (method === "apikeys.setSeatKeys") {
        state.enabled = params?.enabled === true;
        return { ok: true, payload: { enabled: state.enabled, ended: 0 } };
      }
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
import { SEAT_KEYS_SWITCH_SENTENCE, seatKeyEndLabel } from "@/lib/seatKeys";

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
  state.enabled = false;
  state.calls = [];
});

describe("seat keys on the API keys page", () => {
  it("lists a seat key with its machine, holder, division and task in its own section, not among the model keys", async () => {
    state.keys = [key(), seatKey()];
    state.enabled = true;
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

  it("says in a sentence what the switch allows, shows it off, and turns it on through apikeys.setSeatKeys", async () => {
    renderPage();
    const toggle = await screen.findByRole("switch", { name: "Let agents make seat keys" });
    expect(screen.getByText(SEAT_KEYS_SWITCH_SENTENCE)).toBeTruthy();
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    await waitFor(() => expect(state.calls).toContainEqual(["apikeys.setSeatKeys", { enabled: true }]));
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
  });

  it("reads an unknown end reason as plain ended", () => {
    expect(seatKeyEndLabel("something-new")).toBe("ended");
    expect(seatKeyEndLabel(undefined)).toBe("ended");
  });
});
