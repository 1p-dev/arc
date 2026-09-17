/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderSetupScreen } from "@/components/setup/ProviderSetupScreen";
import {
  PROVIDER_DATA_TERMS_STORAGE_KEY,
  customEndpointProviderId,
  isProviderDataTermsConfirmed,
  providerDataTermsCopy,
  providerDataTermsId,
  setProviderDataTermsConfirmed,
} from "@/lib/provider-data-terms";

const mocks = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request, httpBaseUrl: "https://gateway.example.test", token: "test-token" }),
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
    ready: true,
    allProjects: false,
    scope: { kind: "project", projectId: "test-project" },
    scopeProjectId: "test-project",
    requireProjectId: () => "test-project",
    lastProjectId: "test-project",
    selectedProjectId: "test-project",
  }),
}));

beforeEach(() => {
  window.localStorage.clear();
  mocks.request.mockReset();
  mocks.request.mockImplementation(async (method: string) => {
    if (method === "onboard.oauth.start") {
      return { ok: true, payload: { authUrl: "https://auth.example.test/sign-in", sessionId: "s", flowType: "redirect" } };
    }
    throw new Error(`Unexpected request: ${method}`);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const consentBox = () => screen.getByRole("checkbox") as HTMLInputElement;
/** The key field has no label of its own; it is the one input that is not the consent box. */
const keyField = async () => {
  await screen.findByRole("button", { name: "Save provider" });
  return document.querySelector("input:not([type=checkbox])") as HTMLInputElement;
};

describe("the provider data terms memory", () => {
  it("remembers one tick per provider AND per kind of connection", () => {
    const subscription = providerDataTermsId("anthropic", "subscription");
    const api = providerDataTermsId("anthropic", "api_key");
    expect(subscription).not.toBe(api);

    setProviderDataTermsConfirmed(subscription, true);
    expect(isProviderDataTermsConfirmed(subscription)).toBe(true);
    // The same company's API account is a different set of terms: not confirmed.
    expect(isProviderDataTermsConfirmed(api)).toBe(false);
    expect(isProviderDataTermsConfirmed(providerDataTermsId("openai", "subscription"))).toBe(false);

    // Unticking a box that arrived ticked forgets it.
    setProviderDataTermsConfirmed(subscription, false);
    expect(isProviderDataTermsConfirmed(subscription)).toBe(false);
  });

  it("asks each time, and never throws, when the browser refuses storage", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const id = providerDataTermsId("openai", "api_key");
    expect(() => setProviderDataTermsConfirmed(id, true)).not.toThrow();
    expect(isProviderDataTermsConfirmed(id)).toBe(false);
  });

  it("treats a custom endpoint's host as its provider, and an unparseable one as nobody yet", () => {
    expect(customEndpointProviderId("https://LLM.example.com:11434/v1")).toBe("llm.example.com:11434");
    expect(customEndpointProviderId("llm.example.com/v1")).toBe("llm.example.com");
    expect(customEndpointProviderId("   ")).toBeNull();
    expect(isProviderDataTermsConfirmed(null)).toBe(false);
  });

  it("says whose terms apply, by name, and keeps another company's terms general", () => {
    const subscription = providerDataTermsCopy("Anthropic", "subscription");
    expect(subscription.label).toContain("Anthropic handles my data under its own terms, not Easy's");
    expect(subscription.detail).toContain("may use your chats for training");
    expect(providerDataTermsCopy("Anthropic", "api_key").detail).toContain("API accounts usually have their own commercial terms");
    expect(providerDataTermsCopy("", "custom_endpoint").label).toContain("whoever runs this endpoint");
  });
});

describe("connecting a provider waits for the data terms tick", () => {
  it("keeps Save disabled with a key typed until the box is ticked, then remembers it for that provider and kind only", async () => {
    const first = render(<ProviderSetupScreen embedded initialProviderId="anthropic-api" recheck={() => {}} />);
    fireEvent.change(await keyField(), { target: { value: "sk-test-key" } });

    const save = screen.getByRole("button", { name: "Save provider" });
    expect(consentBox().checked).toBe(false);
    expect(save).toBeDisabled();

    fireEvent.click(consentBox());
    expect(save).toBeEnabled();
    const stored = JSON.parse(window.localStorage.getItem(PROVIDER_DATA_TERMS_STORAGE_KEY) ?? "{}");
    expect(Object.keys(stored)).toEqual(["anthropic-api:api_key"]);
    first.unmount();

    // The same provider and kind again: the box arrives ticked, still visible.
    const again = render(<ProviderSetupScreen embedded initialProviderId="anthropic-api" recheck={() => {}} />);
    await keyField();
    expect(consentBox().checked).toBe(true);
    again.unmount();

    // Another provider's API account was never confirmed.
    render(<ProviderSetupScreen embedded initialProviderId="openai-api" recheck={() => {}} />);
    await keyField();
    expect(consentBox().checked).toBe(false);
    expect(screen.getByRole("button", { name: "Save provider" })).toBeDisabled();
  });

  it("does not let a subscription sign-in start until the box is ticked", async () => {
    render(<ProviderSetupScreen embedded initialProviderId="codex" recheck={() => {}} />);
    const signIn = await screen.findByRole("button", { name: "Sign in with ChatGPT" });
    expect(signIn).toBeDisabled();
    expect(screen.getByRole("checkbox")).toHaveAccessibleName(/handles my data under its own terms, not Easy's/);

    fireEvent.click(consentBox());
    expect(screen.getByRole("button", { name: "Sign in with ChatGPT" })).toBeEnabled();
    const stored = JSON.parse(window.localStorage.getItem(PROVIDER_DATA_TERMS_STORAGE_KEY) ?? "{}");
    expect(Object.keys(stored)).toEqual(["codex:subscription"]);
  });
});
