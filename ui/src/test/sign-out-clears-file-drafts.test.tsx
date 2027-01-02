/** @vitest-environment jsdom */
import { render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

// Every sign-out, and a session that ran out, ends in the login form. Unsaved file edits kept in the browser tab go
// then, so the next person at the browser doesn't find them.

const state = vi.hoisted(() => ({ configured: true, status: "connected" }));
vi.mock("@/gateway/hooks", () => {
  const gateway = { disconnect: vi.fn() };
  return { useGateway: () => gateway, useGatewayStatus: () => ({ status: state.status, error: null }) };
});
vi.mock("@/gateway/settings", () => ({
  SIGN_IN_STORAGE_KEY: "oc:gateway",
  isConfigured: () => state.configured,
  isSignedOut: () => !state.configured,
  loadConfig: () => ({}),
  saveConfig: vi.fn(),
}));
vi.mock("@/gateway/device-identity", () => ({ clearAllDeviceTokens: vi.fn() }));
vi.mock("@/components/setup/SetupForm", () => ({ SetupForm: () => <p>Log in</p> }));

import { SetupGate } from "@/components/setup/SetupGate";
import { draftHolder, fileDraftState, keepFileDraft, leaveFileDraft } from "@/lib/file-tab-drafts";

const FILE = { workspaceId: "ws1", path: "notes/order.md" };

beforeEach(() => {
  state.configured = true;
  state.status = "connected";
  const pane = draftHolder(FILE);
  keepFileDraft(pane, "edited", "file");
  leaveFileDraft(pane);
});

const gate = () => (
  <SetupGate>
    <p>The app</p>
  </SetupGate>
);

it("keeps the drafts while the app is up, through a dropped connection too", () => {
  const view = render(gate());
  state.status = "disconnected";
  view.rerender(gate());
  expect(screen.getByText("The app")).toBeTruthy();
  expect(fileDraftState(FILE)).toBe("stored");
});

it.each([
  ["signed out", { configured: false, status: "disconnected" }],
  ["the browser has to sign in again", { configured: true, status: "pairing-required" }],
])("clears them when the login form shows: %s", (_name, next) => {
  const view = render(gate());
  expect(window.sessionStorage).toHaveLength(1);
  Object.assign(state, next);
  view.rerender(gate());
  expect(screen.getByText("Log in")).toBeTruthy();
  expect(fileDraftState(FILE)).toBeNull();
  expect(window.sessionStorage).toHaveLength(0);
});
