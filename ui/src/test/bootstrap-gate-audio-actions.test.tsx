/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { browserLanguage } from "@/components/BrowserLanguageHint";
import { BootstrapGate } from "@/components/setup/BootstrapGate";
import { GatewayContext } from "@/gateway/store";
import { browserTimeZone } from "@/lib/timezones";

const mocks = vi.hoisted(() => ({
  chatProps: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/gateway/hooks", () => ({
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/components/chat-artifacts/ChatArtifactWorkspace", () => ({
  default: (props: Record<string, unknown>) => {
    mocks.chatProps.push(props);
    return <div data-testid="bootstrap-chat">{props.topRight as ReactNode}</div>;
  },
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

    const providersButton = screen.getByRole("button", { name: "Providers" });
    expect(providersButton).toHaveAttribute("aria-haspopup", "dialog");
    providersButton.focus();
    fireEvent.click(providersButton);
    expect(await screen.findByRole("heading", { name: "Manage providers" })).toBeInTheDocument();
    // The heading is eager and the section is not: `ProvidersSection` is a
    // `lazyWithRetry` import behind `<Suspense fallback={null}>`
    // (`BootstrapGate.tsx:487`), so it mounts a tick after the dialog. Reading
    // it synchronously wins on an idle box and loses under a full-suite run,
    // which is how this file came back red in a sweep where it passed alone.
    expect(await screen.findByTestId("providers-section")).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(providersButton).toHaveFocus();
  });
});
