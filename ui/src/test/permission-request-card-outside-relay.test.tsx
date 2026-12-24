/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  request: vi.fn(async () => ({ ok: true, payload: { request: {} } }) as { ok: boolean; payload?: unknown }),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request }),
}));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

const TARGET = "agent:local-lead:subagent:a2a-platform-lead";
const DEFAULT_TARGET = "agent:ops:subagent:a2a-ops-lead";
const QUESTION = `Mai asks to let Local Lead allow outside turns (webhooks, cron, email, contacts) to message ${TARGET}`;

function renderCard(change: Record<string, unknown>, question = QUESTION) {
  return render(
    <MemoryRouter>
      <SystemNoticeCard
        system={{
          type: "permission-request",
          severity: "info",
          data: {
            source: "permission-request",
            event: "requested",
            requestId: "req-relay-1",
            requesterId: "main",
            requesterName: "Mai",
            targetId: "local-lead",
            targetName: "Local Lead",
            question,
            asked: `let Local Lead allow outside turns (webhooks, cron, email, contacts) to message ${TARGET}`,
            change,
            reason: "Let Grafana webhook alerts reach the Local Platform lead",
            expiresAtMs: Date.now() + 30 * 60 * 1000,
          },
        }}
        text={`${question}. The operator answers on the card.`}
      />
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  mocks.request.mockReset();
  mocks.request.mockImplementation(async () => ({ ok: true, payload: { request: {} } }));
});

const OUTSIDE_STARTERS = [
  "a webhook",
  "an email",
  "a contact",
  "another person's phone call",
  "another Arc instance",
  "a scheduled job that one of them set or whose maker isn't recorded",
] as const;

describe("the outside-relay-targets permission request card", () => {
  it("shows the target session chips, outside-turn reach note, permissions link, and approves via permission.request.resolve", async () => {
    const { container } = renderCard({
      kind: "outside-relay-targets",
      targets: [TARGET],
      expectedPrevious: null,
    });

    expect(screen.getByText(QUESTION)).toBeTruthy();
    expect(container.querySelector(`[data-permission-request-relay-target="${TARGET}"]`)?.textContent).toBe(TARGET);
    const note = container.querySelector("[data-permission-request-relay-note]")?.textContent ?? "";
    expect(note).toContain("This agent will be able to message these chats when it is started by");
    for (const starter of OUTSIDE_STARTERS) {
      expect(note).toContain(starter);
    }
    expect(note).toContain("Nothing is written if the list changes before you answer.");
    expect(container.querySelector("[data-permission-request-permissions-link]")?.getAttribute("href")).toBe(
      "/agents/local-lead/settings/permissions",
    );

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => {
      expect(mocks.request).toHaveBeenCalledWith("permission.request.resolve", {
        id: "req-relay-1",
        decision: "approve",
      });
    });
  });

  it("shows inherited site defaults when clearing a per-agent override with null", () => {
    const { container } = renderCard(
      {
        kind: "outside-relay-targets",
        targets: null,
        expectedPrevious: [TARGET],
        inheritedDefaults: [DEFAULT_TARGET],
      },
      `Mai asks to let Local Lead clear its own outside relay targets and fall back to the site default (${DEFAULT_TARGET})`,
    );

    expect(container.querySelector(`[data-permission-request-relay-target="${DEFAULT_TARGET}"]`)?.textContent).toBe(
      DEFAULT_TARGET,
    );
    const note = container.querySelector("[data-permission-request-relay-note]")?.textContent ?? "";
    expect(note).toContain("Clears this agent's own list. It will use the site default chats above when it is started by");
    for (const starter of OUTSIDE_STARTERS) {
      expect(note).toContain(starter);
    }
    expect(note).toContain("Nothing is written if the list changes before you answer.");
  });

  it("names every outside starter when clearing with no site default and when blocking defaults", () => {
    const clearNoDefault = renderCard(
      {
        kind: "outside-relay-targets",
        targets: null,
        expectedPrevious: [TARGET],
      },
      "Mai asks to let Local Lead clear its list of chats that outside messages can reach",
    );
    const clearNote = clearNoDefault.container.querySelector("[data-permission-request-relay-note]")?.textContent ?? "";
    expect(clearNote).toContain(
      "Clears this agent's list of chats that outside messages can reach. It will no longer be able to message extra chats when it is started by",
    );
    for (const starter of OUTSIDE_STARTERS) {
      expect(clearNote).toContain(starter);
    }
    expect(clearNote).toContain("Nothing is written if the list changes before you answer.");
    clearNoDefault.unmount();

    const block = renderCard(
      {
        kind: "outside-relay-targets",
        targets: [],
        expectedPrevious: null,
        inheritedDefaults: [DEFAULT_TARGET],
      },
      "Mai asks to block site default chats for Local Lead",
    );
    const blockNote = block.container.querySelector("[data-permission-request-relay-note]")?.textContent ?? "";
    expect(blockNote).toContain(
      "This agent will not be able to message any chat on its list or on the site default list when it is started by",
    );
    for (const starter of OUTSIDE_STARTERS) {
      expect(blockNote).toContain(starter);
    }
    expect(blockNote).toContain("Nothing is written if the list changes before you answer.");
  });
});

const HOOK_ID = "webhook:whk_4ee1697683f520874409db9f";
const HOOK_LABEL = "webhook /webhooks/grafana-alerts, agent local-lead";
const TRUSTED_HOOK_QUESTION =
  `Mai asks to let Local Lead trust webhook relays from ${HOOK_ID} (${HOOK_LABEL}) ` +
  "so an approved relay target wakes and acts with its own rights (such as exec, timer, and teammate_send)";

describe("the trusted-relay-hooks permission request card", () => {
  it("shows the hook id chips with human label, plain own-rights warning, permissions link, and approves via permission.request.resolve", async () => {
    const { container } = renderCard(
      {
        kind: "trusted-relay-hooks",
        hooks: [HOOK_ID],
        expectedPrevious: null,
        hookLabels: { [HOOK_ID]: HOOK_LABEL },
      },
      TRUSTED_HOOK_QUESTION,
    );

    expect(screen.getByText(TRUSTED_HOOK_QUESTION)).toBeTruthy();
    const chip = container.querySelector(`[data-permission-request-trusted-hook="${HOOK_ID}"]`)?.textContent ?? "";
    expect(chip).toContain(HOOK_ID);
    expect(chip).toContain(HOOK_LABEL);
    const note = container.querySelector("[data-permission-request-trusted-hooks-note]")?.textContent ?? "";
    expect(note).toContain("with its own rights");
    expect(note).toContain("Hooks carrying email cannot be named");
    expect(note).toContain("cannot always be detected automatically");
    expect(note).toContain("soft framing boundary");
    expect(container.querySelector("[data-permission-request-permissions-link]")?.getAttribute("href")).toBe(
      "/agents/local-lead/settings/permissions",
    );

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => {
      expect(mocks.request).toHaveBeenCalledWith("permission.request.resolve", {
        id: "req-relay-1",
        decision: "approve",
      });
    });
  });

  it("explains that clearing trustedRelayHooks returns webhook relays to outside turns", () => {
    const { container } = renderCard(
      {
        kind: "trusted-relay-hooks",
        hooks: null,
        expectedPrevious: [HOOK_ID],
      },
      "Mai asks to let Local Lead clear its trusted relay hooks so webhook relays no longer wake relay targets with their own rights",
    );

    expect(container.querySelector("[data-permission-request-trusted-hook]")).toBeNull();
    expect(container.querySelector("[data-permission-request-trusted-hooks-note]")?.textContent).toContain(
      "wake relay targets as outside turns only",
    );
  });
});
