import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import FormFlow from "./FormFlow";
import { SecretsRefusedContext, VaultAgainContext } from "./form-context-b";
import { host } from "./test-host-b";
import VaultField from "./VaultField";

const SECRET = "vault-test-value-7f3a9c"; // secret-scan-ok: a test value, not a credential
const persist = { name: "stripe-api-key", kind: "api-key" as const, default: true };

describe("VaultField", () => {
  it("hands the secret to captureSecret once on the form's submit and never leaves it in the DOM", async () => {
    const captureSecret = vi.fn(async () => ({ ok: true }));
    const h = host("f");
    const { container } = render(
      <FormFlow {...h} action={{ event: { name: "connect" } }} submitLabel="Connect">
        <VaultField {...host("stripe-key", { captureSecret })} vaultName="stripe-api-key" label="Secret API key" persist={persist} />
      </FormFlow>,
    );
    const input = screen.getByLabelText("Secret API key") as HTMLInputElement;
    expect(input).toHaveAttribute("type", "password");
    expect(screen.getByText("Arc's Vault")).toBeInTheDocument();
    input.value = SECRET;
    fireEvent.input(input);
    expect(container.innerHTML).not.toContain(SECRET);
    expect(captureSecret).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(captureSecret).toHaveBeenCalledTimes(1);
    expect(captureSecret).toHaveBeenCalledWith({ name: "stripe-api-key", value: SECRET, persist });
    expect(container.innerHTML).not.toContain(SECRET);
    expect(await screen.findByRole("status")).toHaveTextContent("Stored in the vault as stripe-api-key");
    expect(container.querySelector("input[type=password]")).toBeNull();
    expect(container.innerHTML).not.toContain(SECRET);
    expect(h.onAction).toHaveBeenCalledWith({ name: "connect", context: { values: {} } });

    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(captureSecret).toHaveBeenCalledTimes(1);
  });

  // The accessibility audit of 2026-10-13 (lane cards-a11y), item 5: the stored line was a status region drawn with its
  // words, which a screen reader does not announce. The field's region is there, empty, before the capture.
  it("says a capture through a region that is there and empty before it, and draws the words for the eye", async () => {
    const captureSecret = vi.fn(async () => ({ ok: true }));
    const { container } = render(<VaultField {...host("hook", { captureSecret })} vaultName="stripe-webhook-secret" label="Webhook secret" persist={{ name: "stripe-webhook", default: true }} />);
    const region = container.querySelector('.uc-vault [role="status"]') as HTMLElement;
    expect(region).not.toBeNull();
    expect(region).toBeEmptyDOMElement();
    const input = screen.getByLabelText("Webhook secret") as HTMLInputElement;
    input.value = SECRET;
    fireEvent.input(input);
    fireEvent.blur(input);
    // The same node, its words set after it was drawn: the change is what a screen reader announces.
    await waitFor(() => expect(region).toHaveTextContent("Stored in the vault as stripe-webhook"));
    expect(container.querySelector('.uc-vault [role="status"]')).toBe(region);
    expect(screen.getByText(/Stored in the vault/, { selector: ".uc-vault-saved" })).toHaveAttribute("aria-hidden", "true");
    expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
  });

  it("captures on blur outside a form, and passes no persist block when the box is unticked", async () => {
    const captureSecret = vi.fn(async () => ({ ok: true }));
    render(<VaultField {...host("hook", { captureSecret })} vaultName="stripe-webhook-secret" label="Webhook secret" persist={{ name: "stripe-webhook" }} />);
    const input = screen.getByLabelText("Webhook secret") as HTMLInputElement;
    expect(screen.getByRole("checkbox")).not.toBeChecked();
    fireEvent.blur(input);
    expect(captureSecret).not.toHaveBeenCalled();
    input.value = SECRET;
    fireEvent.input(input);
    fireEvent.blur(input);
    expect(captureSecret).toHaveBeenCalledTimes(1);
    expect(captureSecret).toHaveBeenCalledWith({ name: "stripe-webhook-secret", value: SECRET });
    expect(await screen.findByRole("status")).toHaveTextContent("Stored in the vault");
  });

  it("a required empty vault field holds the form's submit; a captured value shows as stored", async () => {
    const h = host("f");
    const { rerender } = render(
      <FormFlow {...h} action={{ event: { name: "connect" } }}>
        <VaultField {...host("k")} vaultName="k" label="Key" required />
      </FormFlow>,
    );
    // The submit stays pressable; a press held back by the empty field sends nothing and focuses it.
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(h.onAction).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByLabelText(/^Key/)).toHaveFocus());
    rerender(
      <FormFlow {...h} action={{ event: { name: "connect" } }}>
        <VaultField {...host("k")} vaultName="k" label="Key" required value={{ captured: true }} />
      </FormFlow>,
    );
    // Drawn with its secret already stored, the field shows it and says nothing new: its region stays empty (lane
    // cards-a11y; a required field's checks block is a second live region, which says "Required" when held).
    expect(await screen.findByText(/Stored in the vault/)).not.toHaveAttribute("aria-hidden");
    expect(screen.getByText(/Stored in the vault/).closest('[role="status"]')).toBeNull();
    expect(document.querySelector('.uc-vault [role="status"]')).toHaveTextContent(/^$/);
    expect(screen.queryByText("Required")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(h.onAction).toHaveBeenCalledTimes(1);
    expect(h.onAction.mock.calls[0][0]).toMatchObject({ name: "connect" });
  });

  it("a refused capture brings the input back and says so", async () => {
    const captureSecret = vi.fn(async () => {
      throw new Error("vault unavailable");
    });
    render(<VaultField {...host("k", { captureSecret })} vaultName="k" label="Key" />);
    const input = screen.getByLabelText("Key") as HTMLInputElement;
    input.value = SECRET;
    fireEvent.input(input);
    fireEvent.blur(input);
    expect(await screen.findByRole("alert")).toHaveTextContent("The vault did not take it");
    expect(screen.getByLabelText("Key")).toBeInTheDocument();
  });

  it("without a vault name the field is not wired: the input is disabled and nothing is captured", () => {
    const captureSecret = vi.fn(async () => ({ ok: true }));
    render(<VaultField {...host("k", { captureSecret })} label="Key" />);
    const input = screen.getByLabelText("Key") as HTMLInputElement;
    expect(input).toBeDisabled();
    expect(screen.getByText("Not connected to the vault yet.")).toBeInTheDocument();
    input.value = SECRET;
    fireEvent.input(input);
    fireEvent.blur(input);
    expect(captureSecret).not.toHaveBeenCalled();
  });

  it("disablePasswordManager turns autocomplete off and tags the input for the managers", () => {
    render(<VaultField {...host("k")} vaultName="k" label="Key" disablePasswordManager />);
    const input = screen.getByLabelText("Key");
    expect(input).toHaveAttribute("autocomplete", "off");
    expect(input).toHaveAttribute("data-1p-ignore", "true");
  });

  it("in a secrets-refused chat, an optional field named in vaultAgain does not block submit while a required field still does", () => {
    const optionalHost = host("f1");
    render(
      <SecretsRefusedContext.Provider value>
        <VaultAgainContext.Provider value={{ at: "1:1", names: ["k"] }}>
          <FormFlow {...optionalHost} action={{ event: { name: "connect" } }} submitLabel="Send optional">
            <VaultField {...host("k1")} vaultName="k" label="Optional key" />
          </FormFlow>
        </VaultAgainContext.Provider>
      </SecretsRefusedContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send optional" }));
    expect(optionalHost.onAction).toHaveBeenCalledTimes(1);

    const requiredHost = host("f2");
    render(
      <SecretsRefusedContext.Provider value>
        <VaultAgainContext.Provider value={{ at: "1:1", names: ["k"] }}>
          <FormFlow {...requiredHost} action={{ event: { name: "connect" } }} submitLabel="Send required">
            <VaultField {...host("k2")} vaultName="k" label="Required key" required />
          </FormFlow>
        </VaultAgainContext.Provider>
      </SecretsRefusedContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send required" }));
    expect(requiredHost.onAction).not.toHaveBeenCalled();
  });
});
