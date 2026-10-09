import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import FormFlow from "./FormFlow";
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
    expect(screen.getByText("Easy Vault")).toBeInTheDocument();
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
    // Found by its words: a required field's checks block is a second live region now (it says "Required" when held).
    expect((await screen.findByText(/Stored in the vault/)).closest('[role="status"]')).not.toBeNull();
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
});
