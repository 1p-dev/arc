/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderDetailModal } from "@/components/ProviderDetailModal";
import { addressFact, shortAddress } from "@/components/provider-detail/account-facts";

/**
 * A router's window lists its Address beside its key (F4, router plan B4): the host and any path prefix, with
 * Change, or "Not set" with Set when it was saved without one.
 */

vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));

afterEach(() => cleanup());

function renderRouter(address: { value?: string; onChange?: () => void }) {
  return render(
    <ProviderDetailModal
      open
      onOpenChange={() => {}}
      providerId="cliproxy"
      title="CLIProxyAPI"
      credential={{ authType: "API key", keyPreview: "Vault key", source: "Saved profile" }}
      address={address}
    />,
  );
}

const addressRow = () => screen.getByText("Address").closest("div") as HTMLElement;

describe("the router's Address fact", () => {
  it("shows host and path beside the key, and Change opens the address card", () => {
    const onChange = vi.fn();
    renderRouter({ value: "https://providers.1p.dev/v1", onChange });
    const row = addressRow();
    expect(row).toHaveTextContent("providers.1p.dev/v1");
    fireEvent.click(within(row).getByRole("button", { name: "Change the router's address" }));
    expect(onChange).toHaveBeenCalledOnce();
  });

  it("reads Not set with Set when the router has no address", () => {
    const onChange = vi.fn();
    renderRouter({ onChange });
    const row = addressRow();
    expect(row).toHaveTextContent("Not set");
    fireEvent.click(within(row).getByRole("button", { name: "Set the router's address" }));
    expect(onChange).toHaveBeenCalledOnce();
  });

  it("offers no Change where the window is read only", () => {
    renderRouter({ value: "https://providers.1p.dev/v1" });
    expect(within(addressRow()).queryByRole("button")).toBeNull();
  });
});

describe("shortAddress", () => {
  it("drops https, keeps http, and keeps the path prefix", () => {
    expect(shortAddress("https://providers.1p.dev")).toBe("providers.1p.dev");
    expect(shortAddress("https://router.example.com:8317/team/v1/")).toBe("router.example.com:8317/team/v1");
    expect(shortAddress("http://10.0.0.5:8317/v1")).toBe("http://10.0.0.5:8317/v1");
    expect(shortAddress("https://u:p@h.example/x?q=1#f")).toBe("h.example/x"); // pii-ok: inert
    expect(shortAddress("javascript:alert(1)")).toBeUndefined();
    expect(addressFact({ value: "javascript:alert(1)" }).value).toBe("Not set");
  });
});
