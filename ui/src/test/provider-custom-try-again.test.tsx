/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderSetupScreen } from "@/components/setup/ProviderSetupScreen";

/** A custom provider's form comes back from a failed save, or a failed test, as it was filled in. */
const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  createItem: vi.fn(),
  deleteItem: vi.fn(),
  saveFails: true,
}));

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

vi.mock("@/gateway/vaultApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/vaultApi")>()),
  createVaultApi: () => ({ create: mocks.createItem, delete: mocks.deleteItem }),
}));

const TYPED_KEY = ["sk", "test", "customretry0123456789"].join("-"); // secret-scan-ok: synthetic test key
const OTHER_KEY = ["sk", "test", "customretry9876543210"].join("-"); // secret-scan-ok: synthetic test key

const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const terms = () => screen.getByRole("checkbox") as HTMLInputElement;
const connects = () => mocks.request.mock.calls.filter(([method]) => method === "providers.connect");

async function fillIn() {
  render(<ProviderSetupScreen initialProviderId="custom" recheck={() => {}} />);
  await screen.findByLabelText("Provider name");
  fireEvent.change(field("Provider name"), { target: { value: "Sample models" } });
  fireEvent.change(field("Base URL"), { target: { value: "https://llm.example.com" } });
  fireEvent.blur(field("Base URL"));
  fireEvent.change(field("API key"), { target: { value: TYPED_KEY } });
  fireEvent.click(terms());
}

const save = () => fireEvent.click(screen.getByRole("button", { name: "Save provider" }));
const tryAgain = async () => fireEvent.click(await screen.findByRole("button", { name: "Try again" }));

beforeEach(() => {
  window.localStorage.clear();
  mocks.saveFails = true;
  mocks.createItem.mockReset();
  mocks.createItem.mockImplementation(async () => ({
    item: { ref: { source: "vault", provider: "player-one", id: `item-${mocks.createItem.mock.calls.length}` } },
  }));
  mocks.deleteItem.mockReset();
  mocks.deleteItem.mockResolvedValue(undefined);
  mocks.request.mockReset();
  mocks.request.mockImplementation(async (method: string) => {
    if (method === "providers.available") return { ok: true, payload: { providers: [] } };
    if (method === "providers.connect" && mocks.saveFails) return { ok: false, error: { message: "No answer" } };
    if (method === "providers.discover") return { ok: false, error: { message: "Not reachable" } };
    return { ok: true, payload: { ok: true } };
  });
});

afterEach(cleanup);

describe("Try again on a custom provider", () => {
  it("goes back to the form with everything as it was typed", async () => {
    await fillIn();
    save();
    await tryAgain();
    expect(await screen.findByLabelText("Provider name")).toHaveValue("Sample models");
    expect(field("Base URL")).toHaveValue("https://llm.example.com");
    expect(field("API key")).toHaveValue(TYPED_KEY);
    expect(field("API key").type).toBe("password");
    expect(terms()).toBeChecked();
    expect(screen.queryByText("No answer")).not.toBeInTheDocument();
  });

  it("saves again with the key it already stored", async () => {
    await fillIn();
    save();
    await tryAgain();
    await screen.findByLabelText("Provider name");
    mocks.saveFails = false;
    save();
    expect(await screen.findByText("Connected")).toBeInTheDocument();
    expect(mocks.createItem).toHaveBeenCalledTimes(1);
    expect(connects()).toHaveLength(2);
    expect(connects()[1][1].credentialRef).toEqual(connects()[0][1].credentialRef);
  });

  it("stores another key when the key is changed before saving again", async () => {
    await fillIn();
    save();
    await tryAgain();
    await screen.findByLabelText("Provider name");
    fireEvent.change(field("API key"), { target: { value: OTHER_KEY } });
    expect(mocks.deleteItem).toHaveBeenCalledTimes(1);
    mocks.saveFails = false;
    save();
    expect(await screen.findByText("Connected")).toBeInTheDocument();
    expect(mocks.createItem).toHaveBeenCalledTimes(2);
    expect(mocks.createItem.mock.calls[1][1]).toBe(OTHER_KEY);
    expect(connects()[1][1].credentialRef).toMatchObject({ id: "item-2" });
  });
});

describe("Test connection on a custom provider", () => {
  it("keeps the typed key when the test fails", async () => {
    await fillIn();
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(await screen.findByText("Not reachable")).toBeInTheDocument();
    await waitFor(() => expect(mocks.createItem).toHaveBeenCalledTimes(1));
    expect(field("API key")).toHaveValue(TYPED_KEY);
  });
});
