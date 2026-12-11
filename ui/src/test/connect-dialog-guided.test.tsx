/**
 * The connect dialog for a provider that brings its own look and its own
 * steps, as Google does: products as tiles with their marks, the chat's
 * handoff questions left to the chat, Gmail's options only with Gmail, the
 * provider's steps with their links, and a plain word about a wrong key file
 * before anything is saved.
 */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectDialog } from "@/components/connections/ConnectDialog";
import type { ConnectionManifest } from "@/components/connections/connection-model";

const request = vi.fn();
const gateway = { request, httpBaseUrl: "http://runtime.test", token: "operator-token" }; // secret-scan-ok: a test fixture
vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway }));
vi.mock("@/gateway/vaultApi", () => ({ captureVaultMaterial: vi.fn() }));

const MARK = "data:image/svg+xml,%3Csvg%2F%3E";

const google: ConnectionManifest = {
  id: "google-workspace",
  label: "Google Workspace",
  description: "One Google account.",
  presentation: {
    group: "accounts",
    gives: ["email"],
    iconUrl: MARK,
    brand: "Google",
    accent: "#1a73e8",
    optionIcons: { gmail: MARK, calendar: MARK, admin: MARK },
  },
  setup: {
    steps: [
      {
        id: "options",
        stage: "options",
        form: {
          title: "Connect your Google account",
          fields: [
            {
              type: "choice",
              id: "administrator",
              label: "Who does the Google page",
              required: true,
              chatOnly: true,
              options: [
                { value: "self", label: "I can do this" },
                { value: "another", label: "Someone else, such as your admin" },
              ],
            },
            {
              type: "multi-choice",
              id: "services",
              label: "What should your agents use?",
              required: true,
              options: [
                { value: "admin", label: "Workspace admin", advanced: true },
                { value: "calendar", label: "Google Calendar" },
                { value: "gmail", label: "Gmail" },
              ],
            },
            {
              type: "choice",
              id: "access",
              label: "Access level",
              required: true,
              default: "readwrite",
              options: [{ value: "readwrite", label: "Read and write" }, { value: "readonly", label: "Read only" }],
            },
            {
              type: "confirm",
              id: "gmailMailbox",
              label: "Let agents read this inbox",
              showWhen: { field: "services", includes: "gmail" },
            },
          ],
        },
      },
      {
        id: "credentials",
        stage: "credentials",
        form: {
          title: "Add the file from Google",
          submitLabel: "Save and connect",
          fields: [
            {
              type: "secret",
              id: "credentialRef",
              label: "The file from Google",
              required: true,
              variant: "longText",
              persist: { name: "google-workspace-client", kind: "credential-bundle" },
            },
          ],
        },
      },
    ],
  },
};

const GUIDE = [
  {
    title: "Turn on the APIs",
    body: "Open each one and click Enable.",
    links: [
      { label: "Enable Gmail", url: "https://console.cloud.google.com/apis/enableflow;apiid=gmail.googleapis.com" },
      { label: "Sneaky", url: "javascript:alert(1)" },
    ],
  },
  {
    title: "Create the key",
    links: [],
    copy: { label: "Redirect address", value: "https://me.test/oauth/google-workspace/callback" },
  },
];

function open() {
  render(
    <ConnectDialog
      manifest={google}
      ownerAgentId="dev"
      onClose={vi.fn()}
      onConnected={vi.fn()}
      onAskAssistant={vi.fn()}
    />,
  );
  return screen.getByRole("dialog");
}

beforeEach(() => {
  vi.clearAllMocks();
  request.mockImplementation(async (method: string) =>
    method === "connections.requirements" ? { ok: true, payload: { guide: GUIDE } } : { ok: true, payload: {} },
  );
});

describe("the guided connect dialog", () => {
  it("shows the products as tiles, and does not ask what only the chat uses", () => {
    const dialog = open();
    expect(within(dialog).getByRole("checkbox", { name: /Calendar/ })).toBeInTheDocument();
    // "Google Calendar" on a tile already wearing Google's marks reads as "Calendar".
    expect(within(dialog).queryByText("Google Calendar")).toBeNull();
    expect(within(dialog).queryByText("Who does the Google page")).toBeNull();
    // Workspace admin waits behind More options.
    expect(within(dialog).queryByRole("checkbox", { name: /Workspace admin/ })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "More options" }));
    expect(within(dialog).getByRole("checkbox", { name: /Workspace admin/ })).toBeInTheDocument();
  });

  it("offers the email inbox only with Gmail chosen, and sends no hidden answer", async () => {
    const dialog = open();
    expect(within(dialog).queryByText("Let agents read this inbox")).toBeNull();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Gmail/ }));
    fireEvent.click(within(dialog).getByLabelText("Let agents read this inbox"));
    // Gmail unticked again: the inbox goes, and so does its answer.
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Calendar/ }));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Gmail/ }));
    expect(within(dialog).queryByText("Let agents read this inbox")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    await within(dialog).findByText("Turn on the APIs");
    expect(request).toHaveBeenCalledWith("connections.requirements", {
      adapter: "google-workspace",
      options: { services: ["calendar"], access: "readwrite" },
    });
  });

  it("walks through the provider's steps with their https links and the address to paste", async () => {
    const dialog = open();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Gmail/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    expect(await within(dialog).findByRole("link", { name: /Enable Gmail/ })).toHaveAttribute(
      "href",
      "https://console.cloud.google.com/apis/enableflow;apiid=gmail.googleapis.com",
    );
    expect(within(dialog).queryByRole("link", { name: /Sneaky/ })).toBeNull();
    expect(within(dialog).getByText("https://me.test/oauth/google-workspace/callback")).toBeInTheDocument();
    expect(within(dialog).getByText("Add the file Google gave you")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: /Copy the steps for them/ })).toBeInTheDocument();
  });

  it("says so before saving when the key is a desktop app's", async () => {
    const dialog = open();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Gmail/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "Paste it instead" }));
    fireEvent.change(within(dialog).getByLabelText("The file from Google"), {
      target: { value: '{"installed":{"client_id":"x"}}' },
    });
    expect(within(dialog).getByText(/for a desktop app/)).toBeInTheDocument();
  });
});
