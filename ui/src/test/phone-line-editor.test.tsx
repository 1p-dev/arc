/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The phone line editor: what it refuses before asking the runtime, what it
 * sends (only the fields that changed, in the runtime's shapes) and how it
 * shows the runtime's own refusal.
 */

const h = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { request },
    toastSuccess: vi.fn(),
    toastError: vi.fn(),
    toastMessage: vi.fn(),
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => h.gateway,
}));

vi.mock("sonner", () => ({
  toast: { success: h.toastSuccess, error: h.toastError, message: h.toastMessage },
}));

import { EDITOR_NOTHING_CHANGED_MESSAGE, PhoneLineEditor } from "@/components/phone-lines/PhoneLineEditor";
import type { PhoneLineSummary } from "@/lib/phone-lines";

const LINE: PhoneLineSummary = {
  lineId: "line_aaaaaaaaaaaa",
  agentId: "main",
  name: "Front desk",
  provider: "vapi",
  mode: "brain",
  numbers: ["+442079460000"],
  operatorNumbers: ["+447700900000"],
  keyPrefix: "ek_abcdefghi…",
  status: "ready",
  controlActions: ["say", "end"],
  control: { url: "{{controlUrl}}", actions: { say: { type: "say" }, end: { type: "end-call" } } },
  flushToken: "<flush />",
  callerChats: "per-caller",
  bindings: [{ number: "+442079460123", chat: "main" }],
  modelUrl: "https://tenant.example.test/v1",
  webhookUrl: "https://tenant.example.test/webhooks/line_aaaaaaaaaaaa",
};

function renderEditor(line: PhoneLineSummary = LINE) {
  const onClose = vi.fn();
  const onSaved = vi.fn();
  render(<PhoneLineEditor line={line} onClose={onClose} onSaved={onSaved} />);
  const dialog = screen.getByRole("dialog");
  return { dialog, onClose, onSaved };
}

function updates() {
  return h.request.mock.calls.filter((call) => call[0] === "phoneLine.update").map((call) => call[1]);
}

beforeEach(() => {
  h.request.mockReset();
  h.request.mockImplementation(async (_method: string, params: Record<string, unknown>) => ({
    ok: true,
    payload: { line: { ...LINE, ...params }, changed: Object.keys(params).filter((key) => key !== "lineId") },
  }));
  h.toastSuccess.mockClear();
  h.toastError.mockClear();
  h.toastMessage.mockClear();
});

afterEach(() => {
  cleanup();
});

describe("PhoneLineEditor", () => {
  it("opens on the line as listed", () => {
    const { dialog } = renderEditor();
    expect(within(dialog).getByRole("heading", { name: "Edit Front desk" })).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Name")).toHaveValue("Front desk");
    expect(within(dialog).getByLabelText("Line numbers")).toHaveValue("+442079460000");
    expect(within(dialog).getByLabelText("Operator numbers")).toHaveValue("+447700900000");
    expect(within(dialog).getByLabelText("Number rules")).toHaveValue("+442079460123 main");
    expect(within(dialog).getByLabelText("Flush token")).toHaveValue("<flush />");
    expect(within(dialog).getByLabelText("Control recipe (JSON)")).toHaveValue(JSON.stringify(LINE.control, null, 2));
    expect(within(dialog).getByRole("radio", { name: "One chat per caller, continued on every call" })).toBeChecked();
    expect(dialog).toHaveTextContent("The key, the webhook secret, the agent and the provider stay as they are");
  });

  it("refuses a control recipe that is not JSON before asking the runtime", async () => {
    const { dialog, onSaved } = renderEditor();
    const control = within(dialog).getByLabelText("Control recipe (JSON)");
    fireEvent.change(control, { target: { value: "{ not json" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    expect(await within(dialog).findByText("The control recipe must be valid JSON.")).toBeInTheDocument();
    expect(control).toHaveAttribute("aria-invalid", "true");
    expect(updates()).toEqual([]);
    expect(onSaved).not.toHaveBeenCalled();

    fireEvent.change(control, { target: { value: "[1, 2]" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    expect(
      await within(dialog).findByText("The control recipe must be a JSON object with url, headers and actions."),
    ).toBeInTheDocument();
    expect(updates()).toEqual([]);
  });

  it("refuses a number rule it cannot read, naming the line", async () => {
    const { dialog } = renderEditor();
    fireEvent.change(within(dialog).getByLabelText("Number rules"), {
      target: { value: "+442079460123 main\n+442079460124" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    expect(
      await within(dialog).findByText(
        "Line 2: write the number, a space, then the chat (main, per-call or a session key).",
      ),
    ).toBeInTheDocument();
    expect(updates()).toEqual([]);
  });

  it("sends only the fields that changed, and hands back the receipt's line", async () => {
    const { dialog, onSaved } = renderEditor();
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "  Reception " } });
    fireEvent.change(within(dialog).getByLabelText("Line numbers"), {
      target: { value: "+442079460000, +44 20 7946 0001" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(updates()).toEqual([
        { lineId: LINE.lineId, name: "Reception", numbers: ["+442079460000", "+44 20 7946 0001"] },
      ]),
    );
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(onSaved.mock.calls[0][0]).toMatchObject({ lineId: LINE.lineId, name: "Reception" });
    expect(h.toastSuccess).toHaveBeenCalledWith("Reception updated");
  });

  it("clears a name, a flush token and the recipe with null, clears the rules with an empty list, and switches the policy", async () => {
    const { dialog } = renderEditor();
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "" } });
    fireEvent.change(within(dialog).getByLabelText("Flush token"), { target: { value: "   " } });
    fireEvent.change(within(dialog).getByLabelText("Control recipe (JSON)"), { target: { value: "" } });
    fireEvent.change(within(dialog).getByLabelText("Number rules"), { target: { value: "\n" } });
    fireEvent.click(within(dialog).getByRole("radio", { name: "A new chat for every call" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(updates()).toEqual([
        {
          lineId: LINE.lineId,
          name: null,
          callerChats: "per-call",
          bindings: [],
          flushToken: null,
          control: null,
        },
      ]),
    );
  });

  it("shows the runtime's refusal beside the form and stays open", async () => {
    h.request.mockResolvedValue({
      ok: false,
      error: {
        code: "phone_line_invalid",
        message: 'numbers: "0207 946 0000" is not a telephone number in E.164 form.',
      },
    });
    const { dialog, onSaved, onClose } = renderEditor();
    fireEvent.change(within(dialog).getByLabelText("Line numbers"), { target: { value: "0207 946 0000" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    const alert = await within(dialog).findByText(/is not a telephone number in E.164 form/);
    expect(alert).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Save changes" })).toBeEnabled();
  });

  it("closes without a request when nothing changed", () => {
    const { dialog, onClose } = renderEditor();
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    expect(updates()).toEqual([]);
    expect(h.toastMessage).toHaveBeenCalledWith(EDITOR_NOTHING_CHANGED_MESSAGE);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
