import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const dialog = vi.hoisted(() => ({ last: null as null | { open: boolean; opensOn: unknown } }));
vi.mock("@/components/add-account/AddAccountDialog", () => ({
  AddAccountDialog: (props: { open: boolean; opensOn: unknown }) => {
    dialog.last = { open: props.open, opensOn: props.opensOn };
    return props.open ? <div data-testid="add-account-dialog" /> : null;
  },
}));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderAccounts: () => ({ data: null, loading: false, refetch: vi.fn() }),
  useProviderUsage: () => ({ data: null, loading: false, refreshing: false, error: null, refetch: vi.fn() }),
}));

import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";

const OPENAI = { provider: "openai", source: "profile" as const, type: "api_key", billing: "pay_per_use" };
const GPT = { id: "gpt-6-sol", name: "GPT-6 Sol", provider: "openai", effort: { levels: ["off", "low", "high"], native: "off", default: "high" } };

function renderOrder(chain: string[], onChange = vi.fn()) {
  render(<ModelRoutingEditor modelList={chain} onChange={onChange} connectedModels={[GPT as never]} connectedProviders={[OPENAI]} />);
  return onChange;
}

describe("an order row whose provider is not connected", () => {
  it("is muted: a Not connected badge, a skipped line, no billing chip and no effort control", () => {
    renderOrder(["openai/gpt-6-sol", "moonshot/kimi-k3"]);
    const row = document.querySelector('[data-routing-row="moonshot/kimi-k3"]') as HTMLElement;
    expect(row.querySelector("[data-not-connected]")).toHaveTextContent("Not connected");
    expect(row.querySelector("[data-row-fix]")).toHaveTextContent("Skipped until Kimi API is connected.");
    expect(row.querySelector("[data-billing]")).toBeNull();
    expect(row.textContent).not.toMatch(/effort|thinking|default$/i);
    // The connected row keeps its own controls.
    const other = document.querySelector('[data-routing-row="openai/gpt-6-sol"]') as HTMLElement;
    expect(other.querySelector("[data-not-connected]")).toBeNull();
    expect(other.querySelector("[data-billing]")).not.toBeNull();
  });

  it("Connect opens Add an account on that provider", () => {
    renderOrder(["moonshot/kimi-k3"]);
    expect(screen.queryByTestId("add-account-dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(screen.getByTestId("add-account-dialog")).toBeInTheDocument();
    expect(dialog.last?.opensOn).toEqual({ step: "connect", providerId: "moonshot" });
  });

  it("keeps the minus: Remove from order takes it out", () => {
    const onChange = renderOrder(["openai/gpt-6-sol", "moonshot/kimi-k3"]);
    fireEvent.click(screen.getByRole("button", { name: "Remove from order: Kimi K 3" }));
    expect(onChange).toHaveBeenCalledWith(["openai/gpt-6-sol"]);
  });

  it("marks nothing while no accounts are known, and nothing for a provider that has an account", () => {
    render(<ModelRoutingEditor modelList={["moonshot/kimi-k3"]} onChange={vi.fn()} connectedModels={[]} connectedProviders={[]} />);
    expect(document.querySelector("[data-not-connected]")).toBeNull();
  });

  it("a model missing from the list but with its account on file is not 'not connected'", () => {
    render(
      <ModelRoutingEditor
        modelList={["moonshot/kimi-k3"]}
        onChange={vi.fn()}
        connectedModels={[]}
        connectedProviders={[OPENAI, { provider: "moonshot", source: "profile", type: "api_key", billing: "pay_per_use" }]}
      />,
    );
    expect(document.querySelector("[data-not-connected]")).toBeNull();
    expect(document.querySelector("[data-billing='pay_per_use']")).not.toBeNull();
  });
});
