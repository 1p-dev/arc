/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { ONBOARDING_SESSION_KEY } from "@/lib/onboardingSession";
import { AddAccountFromChatProvider, AddAiAccountButton, useAddAccountFromChat } from "./AddAccountFromChat";

const dialog = vi.hoisted(() => ({ props: null as Record<string, unknown> | null }));
vi.mock("./AddAccountDialog", () => ({
  AddAccountDialog: (props: Record<string, unknown>) => {
    dialog.props = props;
    return props.open ? <div role="dialog" aria-label="Add an account" /> : null;
  },
}));

type Answer = { ok: boolean; payload?: unknown };

function gatewayWith(answer: () => Answer) {
  const request = vi.fn(async (_method: string, _params: unknown) => answer());
  return { request, status: "connected", error: null, onStatus: () => () => {} };
}

/** As the chat draws it in the app: the button only where the corner has the offer. */
function Corner() {
  return useAddAccountFromChat()?.offerInCorner ? <AddAiAccountButton /> : null;
}

function renderChat(gateway: ReturnType<typeof gatewayWith>, sessionKey = ONBOARDING_SESSION_KEY, readOnly = false) {
  return render(
    <GatewayContext.Provider value={gateway as never}>
      <AddAccountFromChatProvider sessionKey={sessionKey} readOnly={readOnly}>
        <Corner />
      </AddAccountFromChatProvider>
    </GatewayContext.Provider>,
  );
}

const name = { name: "Add AI account" };

describe("adding an AI account from the chat", () => {
  afterEach(cleanup);

  it("asks as the welcome opens, names the chat as the window opens, and asks again once it has closed", async () => {
    let freeTrial = true;
    const gateway = gatewayWith(() => ({ ok: true, payload: { freeTrial } }));
    renderChat(gateway);
    const asked = ["onboarding.ownAccount", { sessionKey: ONBOARDING_SESSION_KEY }];
    expect(gateway.request.mock.calls).toEqual([asked]);

    fireEvent.click(await screen.findByRole("button", name));
    expect(await screen.findByRole("dialog", { name: "Add an account" })).toBeInTheDocument();
    // The chooser, as on the Accounts page: nothing picked for them.
    expect(dialog.props).toMatchObject({ opensOn: { step: "choose" } });
    expect(gateway.request.mock.calls[1]).toEqual([
      "onboarding.ownAccount",
      { sessionKey: ONBOARDING_SESSION_KEY, opening: true },
    ]);

    freeTrial = false;
    act(() => (dialog.props?.onClose as () => void)());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(gateway.request.mock.calls[2]).toEqual(asked);
    // Their own account is connected: the top right button has gone.
    await waitFor(() => expect(screen.queryByRole("button", name)).toBeNull());
  });

  it("shows no button without a trial, in another chat, in one only read, or to somebody who may not add accounts", async () => {
    const without = gatewayWith(() => ({ ok: true, payload: { freeTrial: false } }));
    renderChat(without);
    await waitFor(() => expect(without.request).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(screen.queryByRole("button", name)).toBeNull();
    cleanup();

    const trial = gatewayWith(() => ({ ok: true, payload: { freeTrial: true } }));
    renderChat(trial, "agent:main:aa:other");
    renderChat(trial, ONBOARDING_SESSION_KEY, true);
    await act(async () => {});
    expect(trial.request).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", name)).toBeNull();
    cleanup();

    const refused = gatewayWith(() => ({ ok: false, payload: { error: "owner_only" } }));
    render(
      <GatewayContext.Provider value={refused as never}>
        <AddAccountFromChatProvider sessionKey={ONBOARDING_SESSION_KEY} readOnly={false}>
          <AddAiAccountButton />
        </AddAccountFromChatProvider>
      </GatewayContext.Provider>,
    );
    await waitFor(() => expect(screen.queryByRole("button", name)).toBeNull());
  });
});
