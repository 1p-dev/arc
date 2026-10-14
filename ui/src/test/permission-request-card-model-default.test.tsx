import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

// A request to change one of the instance's model defaults (the models tool
// raises it): the card shows the provider's logo, the model and the setting,
// Approve and No, and no Permissions link, since it is about the instance and
// not an agent. Fixture names only.

const mocks = vi.hoisted(() => ({
  request: vi.fn(async () => ({ ok: true, payload: { request: {} } }) as { ok: boolean; payload?: unknown }),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request }),
}));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

const WINDOW_MS = 30 * 60 * 1000;

function card(change: Record<string, unknown>) {
  return (
    <MemoryRouter>
      <SystemNoticeCard
        system={{
          type: "permission-request",
          severity: "info",
          data: {
            source: "permission-request",
            event: "requested",
            requestId: "req-1",
            requesterId: "helper",
            requesterName: "Helper",
            targetId: "helper",
            targetName: "Helper",
            question: "Helper asks to make Fixture Speech Fast the default speech model",
            asked: "make Fixture Speech Fast the default speech model",
            change,
            reason: "The operator asked for quicker spoken replies",
            expiresAtMs: Date.now() + WINDOW_MS,
          },
        }}
        text="Helper asks to make Fixture Speech Fast the default speech model. The operator answers on the card."
      />
    </MemoryRouter>
  );
}

const speech = {
  kind: "model-default",
  setting: "speech",
  provider: "player-one-fixture-voice",
  model: "fixture-speech-fast",
  label: "Fixture Speech Fast",
};

afterEach(() => {
  mocks.request.mockReset();
  mocks.request.mockImplementation(async () => ({ ok: true, payload: { request: {} } }));
});

describe("the model default request card", () => {
  it("shows the model, its provider and the setting, with Approve and No and no Permissions link", () => {
    const { container } = render(card(speech));
    expect(screen.getByText("Helper asks to make Fixture Speech Fast the default speech model")).toBeTruthy();
    expect(container.querySelector('[data-permission-request-model="player-one-fixture-voice/fixture-speech-fast"]')?.textContent).toBe(
      "Fixture Speech Fast",
    );
    expect(container.querySelector('[data-permission-request-setting="speech"]')?.textContent).toBe("Speech");
    expect(container.querySelector("[data-permission-request-provider]")).toBeTruthy();
    expect(screen.getByRole("button", { name: /approve/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^no$/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /always/i })).toBeNull();
    expect(container.querySelector("[data-permission-request-permissions-link]")).toBeNull();
  });

  it("names a pick's effort beside the model", () => {
    const { container } = render(
      card({ ...speech, setting: "fast", model: "fixture-mini", label: "Fixture Mini", effort: "low" }),
    );
    expect(container.querySelector("[data-permission-request-model]")?.textContent).toBe("Fixture Mini at low");
    expect(container.querySelector('[data-permission-request-setting="fast"]')?.textContent).toBe(
      "Fast model for background jobs",
    );
  });

  it("says what kind of account the job would run on, beside the provider, and nothing when the request does not say", () => {
    const { container, unmount } = render(card({ ...speech, accountKind: "api" }));
    const label = container.querySelector("[data-account-kind]");
    expect(label?.textContent).toBe("API");
    expect(label?.getAttribute("title")).toBe("API: an API key, billed per token by the provider.");
    unmount();
    expect(render(card(speech)).container.querySelector("[data-account-kind]")).toBeNull();
    // A kind the card does not know is not drawn.
    expect(render(card({ ...speech, accountKind: "free" })).container.querySelector("[data-account-kind]")).toBeNull();
  });

  it("answers through permission.request.resolve", async () => {
    render(card(speech));
    fireEvent.click(screen.getByRole("button", { name: /approve/i }));
    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith("permission.request.resolve", { id: "req-1", decision: "approve" }),
    );
  });
});
