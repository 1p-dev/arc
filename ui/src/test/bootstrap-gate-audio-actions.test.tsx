/** @vitest-environment jsdom */

import { useContext, type ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AddAccountFromChatProvider } from "@/components/add-account/AddAccountFromChat";
import { browserLanguage } from "@/components/BrowserLanguageHint";
import { BootstrapGate } from "@/components/setup/BootstrapGate";
import { GatewayContext } from "@/gateway/store";
import { browserTimeZone } from "@/lib/timezones";

const mocks = vi.hoisted(() => ({
  chatProps: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => useContext(GatewayContext),
  useGatewayStatus: () => ({ status: "connected", error: null }),
  useFeatures: () => null,
}));

vi.mock("@/components/chat-artifacts/ChatArtifactWorkspace", () => ({
  default: (props: Record<string, unknown>) => {
    mocks.chatProps.push(props);
    return (
      <AddAccountFromChatProvider sessionKey={props.sessionKey as string} readOnly={false}>
        <div data-testid="bootstrap-chat">{props.topRight as ReactNode}</div>
      </AddAccountFromChatProvider>
    );
  },
}));

vi.mock("@/components/add-account/AddAccountDialog", () => ({
  AddAccountDialog: ({ open }: { open: boolean }) => (open ? <div role="dialog" aria-label="Add an account" /> : null),
}));

vi.mock("@/components/settings/ProvidersSection", () => ({
  ProvidersSection: () => <div data-testid="providers-section" />,
}));

describe("BootstrapGate composer actions", () => {
  beforeEach(() => {
    localStorage.clear();
    mocks.chatProps.length = 0;
  });

  afterEach(() => {
    cleanup();
  });

  it("keeps voice messages while hiding conversation modes in onboarding", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "onboarding.status") {
        return { ok: true, payload: { onboarded: false } };
      }
      if (method === "onboarding.kickoff") {
        return { ok: true, payload: { ensured: true, status: "queued" } };
      }
      if (method === "onboarding.ownAccount") {
        return { ok: true, payload: { freeTrial: true } };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });

    render(
      <GatewayContext.Provider value={{ request } as never}>
        <BootstrapGate><div>Application</div></BootstrapGate>
      </GatewayContext.Provider>,
    );

    await screen.findByTestId("bootstrap-chat");
    const expectedKickoffParams = {
      ...(browserLanguage() ? { languageHint: browserLanguage() } : {}),
      ...(browserTimeZone() ? { timezoneHint: browserTimeZone() } : {}),
    };
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        "onboarding.kickoff",
        expect.objectContaining({
          languageHint: expect.any(String),
          timezoneHint: expect.any(String),
        }),
      ),
    );
    expect(request).toHaveBeenCalledWith("onboarding.kickoff", expectedKickoffParams);
    await waitFor(() => expect(mocks.chatProps.at(-1)).toMatchObject({
      hideAttachments: true,
      hideChatHeaderControls: true,
      hideRightPanel: true,
      hideTranscriptScrollbar: true,
      hideSpeakBack: true,
      hideVoiceCall: true,
    }));
    expect(mocks.chatProps.at(-1)).not.toHaveProperty("autoSendMessage");
    expect(mocks.chatProps.at(-1)).not.toHaveProperty("hideAudioActions");

    // The top right button opens the Add account window itself, not the list of accounts.
    expect(screen.queryByRole("button", { name: "Providers" })).toBeNull();
    const addButton = screen.getByRole("button", { name: "Add AI account" });
    expect(addButton).toHaveAttribute("aria-haspopup", "dialog");
    fireEvent.click(addButton);
    expect(await screen.findByRole("dialog", { name: "Add an account" })).toBeInTheDocument();
    expect(screen.queryByTestId("providers-section")).toBeNull();
  });
});
