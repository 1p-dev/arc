import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  firstProblem,
  givesLine,
  optionsFrom,
  safeIcon,
  safeLink,
  type ConnectionManifest,
  type ConnectionStep,
} from "@/components/connections/connection-model";
import ExternalConnections from "@/pages/ExternalConnections";
import BrokeredFinish from "@/pages/BrokeredFinish";

const request = vi.fn();
const captureVaultMaterial = vi.fn();
const openWithPrompt = vi.fn();

// One client for the page's life, as the app has: a new one each render would reload it for ever.
// The events the page listens to, so a test can send one as the runtime would.
const listeners = new Map<string, Array<(payload: unknown) => void>>();
const on = (event: string, handler: (payload: unknown) => void) => {
  listeners.set(event, [...(listeners.get(event) ?? []), handler]);
  return () => listeners.set(event, (listeners.get(event) ?? []).filter((entry) => entry !== handler));
};
const emit = (event: string, payload: unknown) => (listeners.get(event) ?? []).forEach((handler) => handler(payload));
const gateway = { request, on, httpBaseUrl: "http://runtime.test", token: "operator-token" }; // secret-scan-ok: a test fixture
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
}));
vi.mock("@/gateway/vaultApi", () => ({
  captureVaultMaterial: (...args: unknown[]) => captureVaultMaterial(...args),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt }),
}));

const dropbox: ConnectionManifest = {
  id: "dropbox",
  label: "Dropbox",
  description: "Sync folders.",
  presentation: { group: "storage", gives: ["storage"], termsUrl: "https://dropbox.test/terms", iconUrl: "javascript:alert(1)" },
  setup: {
    steps: [
      {
        id: "options",
        stage: "options",
        form: {
          title: "Connect Dropbox",
          fields: [{ type: "text", id: "clientId", label: "App key", required: true }],
        },
      },
      {
        id: "credentials",
        stage: "credentials",
        form: {
          title: "Add the app secret",
          submitLabel: "Save and connect",
          fields: [
            {
              type: "secret",
              id: "credentialRef",
              label: "App secret",
              required: true,
              persist: { name: "dropbox-app", kind: "credential-bundle", tags: ["dropbox"] },
            },
          ],
        },
      },
    ],
  },
};

function answers(overrides: Record<string, unknown> = {}) {
  const table: Record<string, unknown> = {
    "connections.catalogue": { adapters: [dropbox], signIn: { ready: true }, ownerAgentId: "dev" },
    "connections.list": { connections: [] },
    "channels.status": {
      channelOrder: ["telegram"],
      channelLabels: { telegram: "Telegram" },
      channels: { telegram: {} },
      channelAccounts: { telegram: [{ accountId: "a", connected: true }] },
    },
    "connections.requirements": {
      callbackUrl: "https://me.test/oauth/dropbox/callback",
      consoleUrl: "https://dropbox.test/apps",
      notes: ["Create a Scoped access app."],
      permissions: ["files.content.read"],
    },
    "connections.start": { connectionId: "state-1", authorizationUrl: "https://dropbox.test/authorize?x=1" },
    "connections.status": { status: "pending" },
    "connections.disconnect": { ok: true },
    "channel.pair.list": { requests: [] },
    "channel.pair.approve": { ok: true },
    "channel.allow.list": { entries: [] },
    "channel.allow.remove": { removed: true },
    ...overrides,
  };
  answered = async (method: string) =>
    table[method] instanceof Error
      ? { ok: false, error: { message: (table[method] as Error).message } }
      : { ok: true, payload: table[method] };
  request.mockImplementation(async (method: string) => await answered(method));
}

/** The current table's answer to a method, for a test that answers a few methods of its own. */
let answered: (method: string) => Promise<unknown> = async () => ({ ok: true, payload: undefined });

/** A messaging app's card in the section, found by the panel its header controls. */
const channelCard = async (id: string) => {
  await waitFor(() => expect(document.querySelector(`[aria-controls="channel-panel-${id}"]`)).not.toBeNull());
  return document.querySelector(`[aria-controls="channel-panel-${id}"]`)!.closest("div.rounded-lg") as HTMLElement;
};

const Where = () => <div data-testid="where">{useLocation().pathname}</div>;

const page = (path = "/admin/connections") =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <ExternalConnections />
    </MemoryRouter>,
  );

describe("the Connections page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    answers();
  });

  it("draws each row from the catalogue, the messaging apps in their own section, and phone lines", async () => {
    page();
    expect(await screen.findByText("Dropbox")).toBeInTheDocument();
    expect(screen.getByText(/Files/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Terms" })).toHaveAttribute("href", "https://dropbox.test/terms");
    expect(await channelCard("telegram")).toBeInTheDocument();
    expect(screen.getByText("Connected")).toBeInTheDocument();
    const phones = screen.getByText("Phone lines").closest("li") as HTMLElement;
    expect(within(phones).getByRole("link", { name: "Manage" })).toHaveAttribute("href", "/admin/phone-lines");
  });

  it("does not draw a mark from an address that is not an image", async () => {
    const { container } = page();
    await screen.findByText("Dropbox");
    expect(container.querySelector("img")).toBeNull();
  });

  it("runs the steps: asks, shows what to set up, saves the secret through capture only, and sends to sign-in", async () => {
    captureVaultMaterial.mockResolvedValue({ persisted: { ref: { id: "item-1" } } });
    page();
    fireEvent.click(await screen.findByRole("button", { name: "Connect" }));

    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    expect(await within(dialog).findByText("App key is needed.")).toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText("App key"), { target: { value: "key-1" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));

    expect(await within(dialog).findByText("https://me.test/oauth/dropbox/callback")).toBeInTheDocument();
    expect(within(dialog).getByText("Create a Scoped access app.")).toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText("App secret"), { target: { value: "s3cret" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save and connect" }));

    const link = await within(dialog).findByRole("link", { name: /Continue with Dropbox/ });
    expect(link).toHaveAttribute("href", "https://dropbox.test/authorize?x=1");
    expect(link).toHaveAttribute("rel", expect.stringContaining("noopener"));

    expect(captureVaultMaterial).toHaveBeenCalledWith(
      "http://runtime.test",
      "operator-token",
      "s3cret",
      expect.objectContaining({
        operation: "user-prompt",
        // The installation's default agent, as the catalogue names it, never a literal main.
        agentId: "dev",
        persist: expect.objectContaining({ name: "dropbox-app", kind: "credential-bundle" }),
      }),
    );
    expect(request).toHaveBeenCalledWith("connections.start", {
      adapter: "dropbox",
      credentialItemId: "item-1",
      options: { clientId: "key-1" },
    });
    // The secret went to Vault and nowhere else.
    expect(JSON.stringify(request.mock.calls)).not.toContain("s3cret");
  });

  it("says which permissions the app did not grant, when a sign-in comes back short", async () => {
    answers({ "connections.status": { status: "failed", errorCode: "missing_scopes" } });
    captureVaultMaterial.mockResolvedValue({ persisted: { ref: { id: "item-1" } } });
    page();
    fireEvent.click(await screen.findByRole("button", { name: "Connect" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("App key"), { target: { value: "k" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    fireEvent.change(await within(dialog).findByLabelText("App secret"), { target: { value: "s" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save and connect" }));
    expect(
      await within(dialog).findByText(/did not grant every permission it needs: files\.content\.read/, {}, { timeout: 6000 }),
    ).toBeInTheDocument();
  }, 15000);

  it("saves a secret under the name the catalogue gives", async () => {
    const named: ConnectionManifest = {
      ...dropbox,
      setup: {
        steps: dropbox.setup.steps.map((step) => ({
          ...step,
          form: {
            ...step.form,
            fields: step.form.fields.map((field) =>
              field.persist ? { ...field, persist: { ...field.persist, name: "dropbox-app-abc" } } : field,
            ),
          },
        })),
      },
    };
    answers({ "connections.catalogue": { adapters: [named], signIn: { ready: true } } });
    captureVaultMaterial.mockResolvedValue({ persisted: { ref: { id: "item-2" } } });
    page();
    fireEvent.click(await screen.findByRole("button", { name: "Connect" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("App key"), { target: { value: "k" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    fireEvent.change(await within(dialog).findByLabelText("App secret"), { target: { value: "s" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save and connect" }));
    await waitFor(() => expect(captureVaultMaterial).toHaveBeenCalled());
    const intent = captureVaultMaterial.mock.calls[0][3] as { persist: { name: string } };
    expect(intent.persist.name).toBe("dropbox-app-abc");
  });

  it("reconnects with the stored app, asking nothing when the server needs nothing", async () => {
    answers({
      "connections.list": {
        connections: [{ adapter: "dropbox", label: "Dropbox", connectionRef: { id: "c1" }, accountEmail: "me@example.com", enabled: true, gives: ["storage"] }],
      },
    });
    page();
    fireEvent.click(await screen.findByRole("button", { name: "Reconnect" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByRole("link", { name: /Continue with Dropbox/ })).toBeInTheDocument();
    expect(request).toHaveBeenCalledWith("connections.start", { adapter: "dropbox", credentialItemId: "c1", options: {} });
    expect(captureVaultMaterial).not.toHaveBeenCalled();
  });

  it("asks its questions on reconnect when the server refuses without them, and never asks the secret", async () => {
    answers({
      "connections.list": {
        connections: [{ adapter: "dropbox", label: "Dropbox", connectionRef: { id: "c1" }, enabled: true, gives: ["storage"] }],
      },
      "connections.start": new Error("services are required"),
    });
    page();
    fireEvent.click(await screen.findByRole("button", { name: "Reconnect" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByLabelText("App key")).toBeInTheDocument();
    expect(within(dialog).queryByLabelText("App secret")).toBeNull();
  });

  it("says plainly why signing in is off, and keeps Connect off, with no public address", async () => {
    answers({ "connections.catalogue": { adapters: [dropbox], signIn: { ready: false, reason: "no url" } } });
    page();
    expect(await screen.findByText("Signing in needs a public https address")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Connect" })).toBeDisabled();
    expect(screen.queryByText("no url")).toBeNull();
  });

  it("confirms a disconnect, sends the connection's own id, and reads the list again", async () => {
    answers({
      "connections.list": {
        connections: [{ adapter: "dropbox", label: "Dropbox", connectionRef: { id: "c1" }, accountEmail: "me@example.com", enabled: true, gives: ["storage"] }],
      },
    });
    page();
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
    expect(request).not.toHaveBeenCalledWith("connections.disconnect", expect.anything());
    const confirm = await screen.findByRole("dialog");
    fireEvent.click(within(confirm).getByRole("button", { name: "Disconnect" }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("connections.disconnect", { adapter: "dropbox", itemId: "c1" }),
    );
  });

  it("still shows messaging apps when the connection service is down, with the reason", async () => {
    answers({ "connections.catalogue": new Error("The connection service is not running.") });
    page();
    expect(await channelCard("telegram")).toBeInTheDocument();
    expect(screen.getByText("The connection service is not running.")).toBeInTheDocument();
  });

  it("opens a provider's steps from an agent's Connect card link", async () => {
    page("/admin/connections?connect=dropbox");
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByLabelText("App key")).toBeInTheDocument();
  });

  it("comes back to where it was sent from, once connected, and never to another site", async () => {
    answers({ "connections.status": { status: "complete", accountEmail: "me@example.com" } });
    captureVaultMaterial.mockResolvedValue({ persisted: { ref: { id: "item-1" } } });
    const steps = async () => {
      const dialog = await screen.findByRole("dialog");
      fireEvent.change(within(dialog).getByLabelText("App key"), { target: { value: "k" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
      fireEvent.change(await within(dialog).findByLabelText("App secret"), { target: { value: "s" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Save and connect" }));
      fireEvent.click(await within(dialog).findByRole("button", { name: "Done" }, { timeout: 6000 }));
    };
    const first = render(
      <MemoryRouter initialEntries={["/admin/connections?connect=dropbox&back=%2Fworkspaces%2Fw1"]}>
        <ExternalConnections />
        <Where />
      </MemoryRouter>,
    );
    await steps();
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/workspaces/w1"));
    first.unmount();

    render(
      <MemoryRouter initialEntries={["/admin/connections?connect=dropbox&back=%2F%2Fevil.example"]}>
        <ExternalConnections />
        <Where />
      </MemoryRouter>,
    );
    await steps();
    expect(screen.getByTestId("where")).toHaveTextContent("/admin/connections");
  }, 20000);

  // `back` arrives in a link: one the browser reads as another site ("/\\host", a tab, dot segments) is dropped.
  for (const back of ["%2F%5Cevil.example", "%2F%09%2Fevil.example", "%2Fx%2F..%2F%2Fevil.example"]) {
    it(`never goes back to ${back}, which leaves the app`, async () => {
      answers({ "connections.status": { status: "complete", accountEmail: "me@example.com" } });
      captureVaultMaterial.mockResolvedValue({ persisted: { ref: { id: "item-1" } } });
      render(
        <MemoryRouter initialEntries={[`/admin/connections?connect=dropbox&back=${back}`]}>
          <ExternalConnections />
          <Where />
        </MemoryRouter>,
      );
      const dialog = await screen.findByRole("dialog");
      fireEvent.change(within(dialog).getByLabelText("App key"), { target: { value: "k" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
      fireEvent.change(await within(dialog).findByLabelText("App secret"), { target: { value: "s" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Save and connect" }));
      fireEvent.click(await within(dialog).findByRole("button", { name: "Done" }, { timeout: 6000 }));
      expect(screen.getByTestId("where")).toHaveTextContent("/admin/connections");
      expect(screen.getByTestId("where")).not.toHaveTextContent("evil");
    }, 20000);
  }

  it("does not open steps from a link to a provider it does not know, or with no way to sign in", async () => {
    page("/admin/connections?connect=nothing-like-this");
    await screen.findByText("Dropbox");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("connects a token app in the page: the token to Vault, only its reference to config", async () => {
    const form = {
      channel: "telegram",
      consoleUrl: "https://t.me/BotFather",
      notes: ["Message @BotFather."],
      secretKeys: { botToken: "botToken" },
      config: { enabled: true },
      step: {
        id: "credentials",
        stage: "credentials",
        form: {
          title: "Connect Telegram",
          submitLabel: "Save and connect",
          fields: [
            {
              type: "secret",
              id: "botToken",
              label: "Telegram bot token",
              required: true,
              persist: { name: "player-one-telegram-default-bot-token", kind: "api-key" },
            },
          ],
        },
      },
    };
    const ref = { source: "vault", provider: "player-one", id: "item-9" };
    captureVaultMaterial.mockResolvedValue({ persisted: { ref } });
    answers({
      "connections.catalogue": { adapters: [dropbox], signIn: { ready: true }, channelForms: [form] },
      "channels.status": {
        channelOrder: ["telegram"],
        channelLabels: { telegram: "Telegram" },
        channels: { telegram: {} },
        channelAccounts: { telegram: [] },
      },
      "config.get": { hash: "h1" },
      "config.patch": { ok: true },
    });
    page();
    const row = await channelCard("telegram");
    fireEvent.click(within(row).getByRole("button", { name: /^Connect/ }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Message @BotFather.")).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText("Telegram bot token"), { target: { value: "123:abc" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save and connect" }));
    expect(await within(dialog).findByText("Telegram is set up")).toBeInTheDocument();
    expect(captureVaultMaterial).toHaveBeenCalledWith(
      "http://runtime.test",
      "operator-token",
      "123:abc",
      expect.objectContaining({ operation: "user-prompt", agentId: "main" }),
    );
    const patched = request.mock.calls.find(([method]) => method === "config.patch")?.[1] as { raw: string; baseHash: string };
    expect(JSON.parse(patched.raw)).toEqual({ channels: { telegram: { enabled: true, botToken: ref } } });
    expect(patched.baseHash).toBe("h1");
    expect(JSON.stringify(request.mock.calls)).not.toContain("123:abc");
  });

  it("switches an app on and gives it its tokens in one write, since switching it on restarts the gateway", async () => {
    const form = {
      channel: "telegram",
      secretKeys: { botToken: "botToken" },
      config: { dmPolicy: "pairing" },
      step: {
        id: "credentials",
        stage: "credentials",
        form: {
          title: "Connect Telegram",
          submitLabel: "Save and connect",
          fields: [
            {
              type: "secret",
              id: "botToken",
              label: "Telegram bot token",
              required: true,
              persist: { name: "player-one-telegram-default-bot-token", kind: "api-key" },
            },
          ],
        },
      },
    };
    const ref = { source: "vault", provider: "player-one", id: "item-9" };
    captureVaultMaterial.mockResolvedValue({ persisted: { ref } });
    answers({
      "connections.catalogue": { adapters: [dropbox], signIn: { ready: true }, channelForms: [form] },
      "channels.status": {
        channelOrder: ["telegram"],
        channelLabels: { telegram: "Telegram" },
        channels: {
          telegram: {
            available: false,
            disabledReason: "disabled_in_config",
            enablePatch: { channels: { telegram: { enabled: true } } },
          },
        },
        channelAccounts: { telegram: [] },
      },
      "config.get": { hash: "h1" },
      "config.patch": { ok: true },
    });
    page();
    const row = await channelCard("telegram");
    fireEvent.click(within(row).getByRole("button", { name: /^Connect/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Telegram bot token"), { target: { value: "123:abc" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save and connect" }));
    expect(await within(dialog).findByText("Telegram is set up")).toBeInTheDocument();
    const patches = request.mock.calls.filter(([method]) => method === "config.patch");
    expect(patches).toHaveLength(1);
    expect(JSON.parse((patches[0]?.[1] as { raw: string }).raw)).toEqual({
      channels: { telegram: { enabled: true, dmPolicy: "pairing", botToken: ref } },
    });
  });

  it("offers to name the approved account as owner during initial channel setup", async () => {
    const form = {
      channel: "telegram",
      notes: ["Open BotFather"],
      secretKeys: { botToken: "botToken" },
      config: { enabled: true, dmPolicy: "pairing" },
      step: {
        kind: "form" as const,
        form: {
          title: "Connect Telegram",
          fields: [
            {
              type: "secret" as const,
              id: "botToken",
              label: "Telegram bot token",
              required: true,
              persist: { name: "player-one-telegram-default-bot-token", kind: "api-key" as const },
            },
          ],
        },
      },
    };
    const ref = { source: "vault", provider: "player-one", id: "item-10" };
    captureVaultMaterial.mockResolvedValue({ persisted: { ref } });
    answers({
      "connections.catalogue": { adapters: [dropbox], signIn: { ready: true }, channelForms: [form] },
      "channels.status": {
        channelOrder: ["telegram"],
        channelLabels: { telegram: "Telegram" },
        channels: {
          telegram: {
            available: false,
            disabledReason: "disabled_in_config",
            enablePatch: { channels: { telegram: { enabled: true } } },
          },
        },
        channelAccounts: { telegram: [] },
      },
      "channel.pair.list": {
        requests: [
          { id: "9001", code: "XY34ZW", label: "@owner", createdAt: "2026-12-24" },
          { id: "9002", code: "CD56EF", label: "@friend", createdAt: "2026-12-24" },
        ],
      },
      "channel.pair.approve": { ok: true, ownerAdded: true, ownerEntry: "telegram:9001" },
      "config.get": { hash: "h1" },
      "config.patch": { ok: true },
    });
    page();
    const row = await channelCard("telegram");
    fireEvent.click(within(row).getByRole("button", { name: /^Connect/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Telegram bot token"), { target: { value: "123:abc" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save and connect" }));
    expect(await within(dialog).findByText("Telegram is set up")).toBeInTheDocument();
    expect(await within(dialog).findByText(/This is me: let this account run owner commands/)).toBeInTheDocument();
    const ownerCheckbox = await within(dialog).findByRole("checkbox");
    expect(ownerCheckbox).toHaveAttribute("aria-checked", "false");
    fireEvent.click(ownerCheckbox);
    expect(ownerCheckbox).toHaveAttribute("aria-checked", "true");
    const approveButtons = within(dialog).getAllByRole("button", { name: /Approve/ });
    fireEvent.click(approveButtons[0]);
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("channel.pair.approve", {
        channel: "telegram",
        code: "XY34ZW",
        setAsOwner: true,
      }),
    );
    await waitFor(() => expect(ownerCheckbox).toHaveAttribute("aria-checked", "false"));
    fireEvent.click(within(dialog).getAllByRole("button", { name: /Approve/ })[1]);
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("channel.pair.approve", {
        channel: "telegram",
        code: "CD56EF",
      }),
    );
  });

  it("approves without setAsOwner when the owner checkbox is left unticked", async () => {
    const form = {
      channel: "telegram",
      notes: ["Open BotFather"],
      secretKeys: { botToken: "botToken" },
      config: { enabled: true, dmPolicy: "pairing" },
      step: {
        kind: "form" as const,
        form: {
          title: "Connect Telegram",
          fields: [
            {
              type: "secret" as const,
              id: "botToken",
              label: "Telegram bot token",
              required: true,
              persist: { name: "player-one-telegram-default-bot-token", kind: "api-key" as const },
            },
          ],
        },
      },
    };
    const ref = { source: "vault", provider: "player-one", id: "item-11" };
    captureVaultMaterial.mockResolvedValue({ persisted: { ref } });
    answers({
      "connections.catalogue": { adapters: [dropbox], signIn: { ready: true }, channelForms: [form] },
      "channels.status": {
        channelOrder: ["telegram"],
        channelLabels: { telegram: "Telegram" },
        channels: {
          telegram: {
            available: false,
            disabledReason: "disabled_in_config",
            enablePatch: { channels: { telegram: { enabled: true } } },
          },
        },
        channelAccounts: { telegram: [] },
      },
      "channel.pair.list": { requests: [{ id: "9002", code: "CD56EF", label: "@guest", createdAt: "2026-12-24" }] },
      "channel.pair.approve": { ok: true },
      "config.get": { hash: "h2" },
      "config.patch": { ok: true },
    });
    page();
    const row = await channelCard("telegram");
    fireEvent.click(within(row).getByRole("button", { name: /^Connect/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Telegram bot token"), { target: { value: "123:abc" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save and connect" }));
    expect(await within(dialog).findByText("Telegram is set up")).toBeInTheDocument();
    const checkbox = await within(dialog).findByRole("checkbox");
    expect(checkbox).toHaveAttribute("aria-checked", "false");
    fireEvent.click(within(dialog).getByRole("button", { name: /Approve/ }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("channel.pair.approve", {
        channel: "telegram",
        code: "CD56EF",
      }),
    );
  });

  it("shows who is waiting to message a connected app, and approves them with one press", async () => {
    answers({
      "channel.pair.list": { requests: [{ id: "4242", code: "AB12CD", label: "@alex", createdAt: "2026-11-09" }] },
    });
    page();
    const row = await channelCard("telegram");
    expect(await within(row).findByText("@alex")).toBeInTheDocument();
    fireEvent.click(within(row).getByRole("button", { name: /Approve/ }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("channel.pair.approve", { channel: "telegram", code: "AB12CD" }),
    );
  });

  it("shows who may message a connected app once its card is opened, by name or by id, and removes one with one press", async () => {
    answers({ "channel.allow.list": { entries: [{ id: "111", label: "@alex" }, { id: "222" }] } });
    page();
    const row = await channelCard("telegram");
    // A detail, not a call to act: closed, the card does not show it.
    expect(within(row).queryByText("Who can message it")).toBeNull();
    fireEvent.click(document.querySelector('[aria-controls="channel-panel-telegram"]') as HTMLElement);
    expect(await within(row).findByText("@alex")).toBeInTheDocument();
    expect(within(row).getByText("222")).toBeInTheDocument();
    fireEvent.click(within(row).getByRole("button", { name: "Remove @alex" }));
    // The account's own list: pairing approved them for the account they wrote to.
    expect(request).toHaveBeenCalledWith("channel.allow.list", { channel: "telegram", accountId: "a" });
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("channel.allow.remove", { channel: "telegram", id: "111", accountId: "a" }),
    );
  });

  it("shows the senders an app's settings list with no Remove, since they are changed in the settings", async () => {
    answers({ "channel.allow.list": { entries: [{ id: "111", label: "@alex", fromSettings: true }] } });
    page();
    const row = await channelCard("telegram");
    fireEvent.click(document.querySelector('[aria-controls="channel-panel-telegram"]') as HTMLElement);
    expect(await within(row).findByText("@alex")).toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: "Remove @alex" })).toBeNull();
  });

  it("says Anyone when an app's settings let everybody message it, with or without named senders", async () => {
    answers({ "channel.allow.list": { entries: [], anyone: true } });
    page();
    const row = await channelCard("telegram");
    fireEvent.click(document.querySelector('[aria-controls="channel-panel-telegram"]') as HTMLElement);
    expect(await within(row).findByText("Anyone")).toBeInTheDocument();
  });

  it("keeps each bot account's senders apart, so one approved on a second bot shows and can be removed", async () => {
    answers({
      "channels.status": {
        channelOrder: ["telegram"],
        channelLabels: { telegram: "Telegram" },
        channels: { telegram: {} },
        channelAccounts: {
          telegram: [
            { accountId: "default", name: "Main bot", connected: true },
            { accountId: "support", name: "Support bot", connected: true },
          ],
        },
      },
    });
    request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "channel.allow.list") {
        const entries = params.accountId === "support" ? [{ id: "999", label: "@customer" }] : [{ id: "111", label: "@alex" }];
        return { ok: true, payload: { entries } };
      }
      if (method === "channel.allow.remove") return { ok: true, payload: { removed: true } };
      return (await answered(method)) as never;
    });
    page();
    const row = await channelCard("telegram");
    fireEvent.click(document.querySelector('[aria-controls="channel-panel-telegram"]') as HTMLElement);
    expect(await within(row).findByText("Who can message Support bot")).toBeInTheDocument();
    expect(within(row).getByText("Who can message Main bot")).toBeInTheDocument();
    fireEvent.click(await within(row).findByRole("button", { name: "Remove @customer" }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("channel.allow.remove", { channel: "telegram", id: "999", accountId: "support" }),
    );
  });

  it("asks nothing about pairing of an app that has none, such as email", async () => {
    answers({
      "channels.status": {
        channelOrder: ["telegram", "email"],
        channelLabels: { telegram: "Telegram", email: "Email" },
        channels: { telegram: {}, email: {} },
        channelAccounts: {
          telegram: [{ accountId: "a", connected: true }],
          email: [{ accountId: "inbox", connected: true }],
        },
        channelHasPairing: { telegram: true, email: false },
      },
    });
    page();
    await channelCard("email");
    fireEvent.click(document.querySelector('[aria-controls="channel-panel-email"]') as HTMLElement);
    fireEvent.click(document.querySelector('[aria-controls="channel-panel-telegram"]') as HTMLElement);
    await waitFor(() => expect(request).toHaveBeenCalledWith("channel.allow.list", { channel: "telegram", accountId: "a" }));
    const asked = request.mock.calls.filter(([method]) => String(method).startsWith("channel.pair") || String(method).startsWith("channel.allow"));
    expect(asked.some(([, params]) => (params as { channel?: string }).channel === "email")).toBe(false);
  });

  it("offers to set up the inbox once Google connects with the inbox option on, with the account in the ask", async () => {
    const [options, credentials] = dropbox.setup.steps;
    const withInbox: ConnectionManifest = {
      ...dropbox,
      setup: {
        ...dropbox.setup,
        steps: [
          {
            ...options,
            form: {
              ...options.form,
              fields: [
                ...options.form.fields,
                {
                  type: "confirm",
                  id: "inbox",
                  label: "Let agents read this inbox",
                  afterConnect: {
                    title: "Set up the inbox",
                    description: "The inbox itself is not set up yet.",
                    assistantPrompt: "Set up the email inbox for {account}.",
                  },
                },
              ],
            },
          },
          credentials,
        ],
      },
    };
    answers({
      "connections.catalogue": { adapters: [withInbox], signIn: { ready: true } },
      "connections.status": { status: "complete", accountEmail: "me@example.com" },
    });
    captureVaultMaterial.mockResolvedValue({ persisted: { ref: { id: "item-1" } } });
    page("/admin/connections?connect=dropbox");
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("App key"), { target: { value: "k" } });
    fireEvent.click(within(dialog).getByRole("switch", { name: "Let agents read this inbox" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    fireEvent.change(await within(dialog).findByLabelText("App secret"), { target: { value: "s" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save and connect" }));
    const setUp = await within(dialog).findByRole("button", { name: "Set up the inbox with the assistant" }, { timeout: 6000 });
    expect(within(dialog).getByText("The inbox itself is not set up yet.")).toBeInTheDocument();
    fireEvent.click(setUp);
    expect(openWithPrompt).toHaveBeenCalledWith("Set up the email inbox for me@example.com.", { mode: "send" });
  }, 15000);

  it("offers nothing more after connecting when no option asks for it", async () => {
    answers({ "connections.status": { status: "complete", accountEmail: "me@example.com" } });
    captureVaultMaterial.mockResolvedValue({ persisted: { ref: { id: "item-1" } } });
    page("/admin/connections?connect=dropbox");
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("App key"), { target: { value: "k" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    fireEvent.change(await within(dialog).findByLabelText("App secret"), { target: { value: "s" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save and connect" }));
    await within(dialog).findByRole("button", { name: "Done" }, { timeout: 6000 });
    expect(within(dialog).queryByRole("button", { name: /with the assistant$/ })).toBeNull();
  }, 15000);

  it("says first that an inbox signs in with the account, and reads the messaging apps again after", async () => {
    answers({
      "connections.list": {
        connections: [
          {
            adapter: "dropbox",
            label: "Dropbox",
            connectionRef: { id: "c1" },
            accountEmail: "me@example.com",
            enabled: true,
            gives: ["storage"],
            usedBy: [{ channel: "email", accountId: "work", address: "me@example.com" }],
          },
        ],
      },
    });
    page();
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
    const confirm = await screen.findByRole("dialog");
    expect(confirm).toHaveTextContent("The email inbox me@example.com signs in with it, and stops receiving and sending mail");
    const statusReads = () => request.mock.calls.filter(([method]) => method === "channels.status").length;
    const before = statusReads();
    fireEvent.click(within(confirm).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(statusReads()).toBeGreaterThan(before), { timeout: 5000 });
  }, 10000);

  it("reads the messaging apps again when the channels' config changes, as when the assistant sets an inbox up", async () => {
    page();
    await channelCard("telegram");
    const statusReads = () => request.mock.calls.filter(([method]) => method === "channels.status").length;
    const before = statusReads();
    emit("config.changed", { reasons: ["models.providers"] });
    emit("config.changed", { reasons: ["channels.email"] });
    await waitFor(() => expect(statusReads()).toBe(before + 1), { timeout: 4000 });
  }, 10000);

  it("hands a person to the assistant from a row", async () => {
    page();
    fireEvent.click(await screen.findByRole("button", { name: "Ask the assistant" }));
    expect(openWithPrompt).toHaveBeenCalledWith(expect.stringContaining("Dropbox"), { mode: "send" });
  });

  it("opens one-click Connect when a managed client is offered, keeps own-app behind Use your own app, and explains Google mailbox limit", async () => {
    const googleBrokered: ConnectionManifest = {
      id: "google-workspace",
      label: "Google Workspace",
      description: "Connect Google.",
      brokered: { offered: true, clientId: "managed-oauth", capabilities: ["email.send", "calendar", "drive.picked"] },
      presentation: { group: "accounts", gives: ["email", "calendar", "storage"], brand: "Google" },
      setup: dropbox.setup,
    };
    answers({
      "connections.catalogue": { adapters: [googleBrokered], signIn: { ready: true }, ownerAgentId: "main" },
      "connections.start": {
        connectionId: "intent-brokered-1",
        authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?x=1",
        clientKind: "brokered",
      },
    });
    page();
    fireEvent.click(await screen.findByRole("button", { name: "Connect" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Sign in with your Google account: no app setup needed.")).toBeTruthy();
    expect(within(dialog).getByText("Send Gmail")).toBeTruthy();
    expect(within(dialog).getByText("Calendar")).toBeTruthy();
    expect(within(dialog).getByText("Drive files you pick")).toBeTruthy();
    const ownAppButtons = within(dialog).getAllByRole("button", { name: /^use your own app$/i });
    expect(ownAppButtons).toHaveLength(1);
    expect(ownAppButtons[0].closest("p")?.textContent).toBe(
      "Reading your inbox isn't included. To let your agent read mail too, use your own app (Personal mode).",
    );
    expect(within(dialog).queryByLabelText("App key")).toBeNull();
    expect(within(dialog).queryByLabelText("App secret")).toBeNull();

    // Switching to "use your own app" shows the own-app form, and Back returns to one-click
    fireEvent.click(ownAppButtons[0]);
    expect(await within(dialog).findByLabelText(/App key/i)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Back" }));

    // Clicking "Continue with Google" sends explicit capabilities without credentialItemId
    fireEvent.click(await within(dialog).findByRole("button", { name: "Continue with Google" }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("connections.start", {
        adapter: "google-workspace",
        options: { capabilities: ["email.send", "calendar", "drive.picked"] },
      }),
    );
    expect(captureVaultMaterial).not.toHaveBeenCalled();
    expect(await within(dialog).findByRole("link", { name: /Continue with Google/i })).toBeTruthy();
  });

  it("renders exact spaced inline own-app copy for Microsoft 365 and storage adapters", async () => {
    const m365Brokered: ConnectionManifest = {
      id: "microsoft-365",
      label: "Microsoft 365",
      description: "Connect Outlook.",
      brokered: { offered: true, clientId: "managed-oauth", capabilities: ["email.send"] },
      presentation: { group: "accounts", gives: ["email"], brand: "Microsoft" },
      setup: dropbox.setup,
    };
    const dropboxBrokered: ConnectionManifest = {
      ...dropbox,
      brokered: { offered: true, clientId: "managed-oauth", capabilities: ["storage"] },
    };
    answers({
      "connections.catalogue": { adapters: [m365Brokered, dropboxBrokered], signIn: { ready: true }, ownerAgentId: "main" },
    });
    page();

    const connectButtons = await screen.findAllByRole("button", { name: "Connect" });
    fireEvent.click(connectButtons[0]);
    const m365Dialog = await screen.findByRole("dialog");
    expect(within(m365Dialog).getByRole("button", { name: "use your own app" }).closest("p")?.textContent).toBe(
      "Reading your inbox isn't included. To let your agent read mail too, use your own app.",
    );
    fireEvent.keyDown(m365Dialog, { key: "Escape" });

    fireEvent.click(connectButtons[1]);
    const dbxDialog = await screen.findByRole("dialog");
    expect(within(dbxDialog).getByRole("button", { name: "Use your own app" }).closest("p")?.textContent).toBe(
      "Want to connect directly? Use your own app.",
    );
  });

  it("shows the own-app path with the one-line reason when mayOffer declines", async () => {
    const reason = "Connect an AI provider before using one-click Google sign-in.";
    const googleDeclined: ConnectionManifest = {
      id: "google-workspace",
      label: "Google Workspace",
      description: "Connect Google.",
      brokered: { offered: false, reason },
      presentation: { group: "accounts", gives: ["email", "calendar", "storage"], brand: "Google" },
      setup: dropbox.setup,
    };
    answers({
      "connections.catalogue": { adapters: [googleDeclined], signIn: { ready: true }, ownerAgentId: "main" },
    });
    page();
    expect(await screen.findByText(reason)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(reason)).toBeTruthy();
    expect(within(dialog).getByLabelText(/App key/i)).toBeTruthy();
  });

  it("displays only the granted capabilities on a connected brokered account", async () => {
    const googleBrokered: ConnectionManifest = {
      id: "google-workspace",
      label: "Google Workspace",
      description: "Connect Google.",
      brokered: { offered: true, clientId: "managed-oauth", capabilities: ["email.send", "calendar", "drive.picked"] },
      presentation: { group: "accounts", gives: ["email", "calendar", "storage"], brand: "Google" },
      setup: dropbox.setup,
    };
    answers({
      "connections.catalogue": { adapters: [googleBrokered], signIn: { ready: true }, ownerAgentId: "main" },
      "connections.list": {
        connections: [
          {
            adapter: "google-workspace",
            label: "Google Workspace",
            clientKind: "brokered",
            grantedCapabilities: ["email.send", "drive.picked"],
            connectionRef: { id: "item-g-1" },
            accountEmail: "ada@example.test", // pii-ok: test fixture
            enabled: true,
            gives: ["email", "storage"],
          },
        ],
      },
    });
    page();
    expect(await screen.findByText("ada@example.test")).toBeTruthy(); // pii-ok: test fixture
    expect(screen.getByText("Send Gmail · Drive files you pick")).toBeTruthy();
  });

  it("offers explicit local removal when no connect client is registered for a brokered account", async () => {
    const googleOwnOnly: ConnectionManifest = {
      id: "google-workspace",
      label: "Google Workspace",
      description: "Connect Google.",
      presentation: { group: "accounts", gives: ["email", "calendar", "storage"], brand: "Google" },
      setup: dropbox.setup,
    };
    answers({
      "connections.catalogue": { adapters: [googleOwnOnly], signIn: { ready: true }, ownerAgentId: "main" },
      "connections.list": {
        connections: [
          {
            adapter: "google-workspace",
            label: "Google Workspace",
            clientKind: "brokered",
            clientAvailable: false,
            grantedCapabilities: ["email.send"],
            connectionRef: { id: "item-g-orphan" },
            accountEmail: "ada@example.test", // pii-ok: test fixture
            enabled: true,
            gives: ["email"],
          },
        ],
      },
      "connections.disconnect": { status: "disconnected", remoteRevocation: "skipped_client_unavailable" },
    });
    page();
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));

    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText(
        "Remove from this install. Player One's connect service couldn't be reached, so also remove Player One from your Google account's permissions page.",
      ),
    ).toBeTruthy();
    // Nothing removed until explicit click
    expect(request).not.toHaveBeenCalledWith("connections.disconnect", expect.anything());

    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from this install" }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("connections.disconnect", {
        adapter: "google-workspace",
        itemId: "item-g-orphan",
        localOnly: true,
      }),
    );
  });

  it("shows the brokered disconnect wording for brokered accounts and keeps main's own-app revocation wording", async () => {
    answers({
      "connections.list": {
        connections: [
          {
            adapter: "dropbox",
            label: "Dropbox",
            clientKind: "brokered",
            connectionRef: { id: "c-brokered" },
            accountEmail: "brokered@example.test", // pii-ok: test fixture
            enabled: true,
            gives: ["storage"],
          },
          {
            adapter: "dropbox",
            label: "Dropbox",
            revocationConfigured: true,
            connectionRef: { id: "c-own-revoke" },
            accountEmail: "own-revoke@example.test", // pii-ok: test fixture
            enabled: true,
            gives: ["storage"],
          },
          {
            adapter: "dropbox",
            label: "Dropbox",
            clientKind: "own-app",
            revocationConfigured: false,
            connectionRef: { id: "c-own-plain" },
            accountEmail: "own-plain@example.test", // pii-ok: test fixture
            enabled: true,
            gives: ["storage"],
          },
        ],
      },
    });
    page();
    await screen.findByText("brokered@example.test"); // pii-ok: test fixture
    const buttons = screen.getAllByRole("button", { name: "Disconnect" });
    expect(buttons).toHaveLength(3);

    fireEvent.click(buttons[0]!);
    let dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Arc will also revoke the connection before removing it\./)).toBeInTheDocument();
    expect(within(dialog).queryByText(/ask the provider to revoke the refresh token/)).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    fireEvent.click(buttons[1]!);
    dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Arc will also ask the provider to revoke the refresh token\./)).toBeInTheDocument();
    expect(within(dialog).queryByText(/revoke the connection before removing it/)).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    fireEvent.click(buttons[2]!);
    dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByText(/Arc will also/)).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  });
});

describe("the page's rules", () => {
  const step: ConnectionStep = {
    id: "s",
    stage: "options",
    form: {
      title: "t",
      fields: [
        { type: "multi-choice", id: "services", label: "Services", required: true },
        { type: "secret", id: "secret", label: "Secret" },
      ],
    },
  };

  it("names the first thing missing", () => {
    expect(firstProblem(step, { services: [] })).toBe("Choose at least one: Services.");
    expect(firstProblem(step, { services: ["mail"] })).toBeNull();
  });

  it("never puts a secret among the options", () => {
    expect(optionsFrom([step], { services: ["mail"], secret: "s3cret" })).toEqual({ services: ["mail"] });
  });

  it("says what a provider gives in words", () => {
    expect(givesLine(["email"])).toBe("Email");
    expect(givesLine(["email", "storage", "calendar"])).toBe("Email, files and calendar");
  });

  it("only trusts https links, and images for marks", () => {
    expect(safeLink("https://a.test/x")).toBe("https://a.test/x");
    expect(safeLink("javascript:alert(1)")).toBeNull();
    expect(safeLink("http://a.test")).toBeNull();
    expect(safeIcon("data:image/svg+xml,x")).toBe("data:image/svg+xml,x");
    expect(safeIcon("data:text/html,x")).toBeNull();
  });
});

describe("BrokeredFinish SPA page", () => {
  it("loads the confirm card immediately with the operator Bearer token and only binds on Connect click", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            kind: "confirm",
            intentId: "intent-123",
            adapter: "google-workspace",
            label: "Google Workspace",
            accountEmail: "ada@example.test", // pii-ok: test fixture
            capabilities: ["email.send", "calendar"],
            csrfToken: "csrf-bound-123", // secret-scan-ok: test fixture
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: "connected",
            adapter: "google-workspace",
            label: "Google Workspace",
            accountEmail: "ada@example.test", // pii-ok: test fixture
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    try {
      render(
        <MemoryRouter initialEntries={["/connections/finish?intent=intent-123"]}>
          <BrokeredFinish />
        </MemoryRouter>,
      );

      expect(await screen.findByText("Connect ada@example.test to this install?")).toBeTruthy(); // pii-ok: test fixture
      expect(screen.getByText("Send Gmail")).toBeTruthy();
      expect(screen.getByText("Calendar")).toBeTruthy();

      // Only the GET status call ran on mount — GET never binds.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [getUrl, getInit] = fetchMock.mock.calls[0]!;
      expect(getUrl).toBe("http://runtime.test/oauth/brokered/finish?intent=intent-123");
      expect(getInit?.method).toBe("GET");
      expect(getInit?.credentials).toBe("same-origin");
      expect((getInit?.headers as Record<string, string>)?.Authorization).toBe("Bearer operator-token");

      fireEvent.click(screen.getByRole("button", { name: "Connect" }));
      expect(await screen.findByText("Google Workspace connected")).toBeTruthy();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [postUrl, postInit] = fetchMock.mock.calls[1]!;
      expect(postUrl).toBe("http://runtime.test/oauth/brokered/finish");
      expect(postInit?.method).toBe("POST");
      expect(postInit?.credentials).toBe("same-origin");
      expect((postInit?.headers as Record<string, string>)?.Authorization).toBe("Bearer operator-token");
      expect(JSON.parse(String(postInit?.body))).toEqual({
        intent: "intent-123",
        action: "confirm",
        csrfToken: "csrf-bound-123", // secret-scan-ok: test fixture
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
