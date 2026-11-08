/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderSetupScreen } from "@/components/setup/ProviderSetupScreen";
import { resolveProviderFamily } from "@/components/modelProviders";
import { PROVIDER_DATA_TERMS_STORAGE_KEY } from "@/lib/provider-data-terms";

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
    throw new Error(`Unexpected request: ${method}`);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** The key field has no label of its own; it is the one input that is not the consent box. */
const keyField = async () => {
  await screen.findByRole("button", { name: "Save provider" });
  return document.querySelector("input:not([type=checkbox])") as HTMLInputElement;
};

describe("the TypeSafe provider card", () => {
  it("says TypeSafe is new and open to anyone before a key is asked for", async () => {
    render(<ProviderSetupScreen embedded initialProviderId="typesafe" recheck={() => {}} />);
    await keyField();
    // A customer without an invitation cannot get a key at all. Saying so here
    // is what stops "I pasted a key and nothing works" reaching support.
    expect(screen.getByText(/anyone can sign up for a key, and its API may still change/)).toBeInTheDocument();
    expect(screen.queryByText(/invitation|private preview/)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open your TypeSafe API keys" })).toHaveAttribute(
      "href",
      "https://console.typesafe.ai/settings/keys",
    );
  });

  it("holds Save back until the customer confirms TypeSafe's own data terms, by name", async () => {
    render(<ProviderSetupScreen embedded initialProviderId="typesafe" recheck={() => {}} />);
    fireEvent.change(await keyField(), { target: { value: "apikey_test" } });

    const save = screen.getByRole("button", { name: "Save provider" });
    const consent = screen.getByRole("checkbox") as HTMLInputElement;
    // Judged text leaves the customer's Player One for TypeSafe, under TypeSafe's terms.
    expect(consent).toHaveAccessibleName(/TypeSafe \(decision models\) handles my data under its own terms, not Player One's/);
    expect(consent.checked).toBe(false);
    expect(save).toBeDisabled();

    fireEvent.click(consent);
    expect(save).toBeEnabled();
    const stored = JSON.parse(window.localStorage.getItem(PROVIDER_DATA_TERMS_STORAGE_KEY) ?? "{}");
    expect(Object.keys(stored)).toEqual(["typesafe:api_key"]);
  });

  it("says before connecting that TypeSafe is also sent the browser pages agents work on (operator, 2026-11-02)", async () => {
    render(<ProviderSetupScreen embedded initialProviderId="typesafe" recheck={() => {}} />);
    await keyField();
    const consent = screen.getByRole("checkbox");
    expect(consent).toHaveAccessibleDescription(/also sent the web pages your agents work on in the browser/);
    expect(consent).toHaveAccessibleDescription(/including pages you are signed in to/);
  });

  it("has a named family, so its rows are never grouped under a prettified id", () => {
    expect(resolveProviderFamily("typesafe").label).toBe("TypeSafe");
  });
});
