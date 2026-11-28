import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildCustomOAuthCapturePayload,
  type ConnectionManifest,
  type CustomOAuthNormalizedConfig,
} from "@/components/connections/connection-model";
import ExternalConnections from "@/pages/ExternalConnections";

const request = vi.fn();
const captureVaultMaterial = vi.fn();
const openWithPrompt = vi.fn();

const gateway = {
  request,
  on: () => () => undefined,
  httpBaseUrl: "http://runtime.test",
  token: "operator-token", // secret-scan-ok: test fixture
};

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

const CUSTOM_OAUTH_MANIFEST: ConnectionManifest = {
  id: "custom-oauth",
  label: "Custom OAuth",
  description: "Connect any OAuth 2.0 API using your own client credentials.",
  presentation: { group: "accounts", gives: [], brand: "Custom OAuth", accent: "#4f46e5" },
  setup: {
    steps: [
      {
        id: "options",
        stage: "options",
        form: {
          title: "Connect a Custom OAuth service",
          submitLabel: "Continue",
          fields: [
            { type: "text", id: "name", label: "Connection name", required: true },
            { type: "text", id: "authorizeUrl", label: "Authorization URL", required: true },
            { type: "text", id: "tokenUrl", label: "Token URL", required: true },
            { type: "text", id: "apiBaseUrl", label: "API base URL", required: true },
            { type: "text", id: "scopes", label: "OAuth scopes", required: true },
            {
              type: "choice",
              id: "access",
              label: "HTTP method access",
              description: "Read-only restricts requests to GET and HEAD only.",
              required: true,
              default: "readonly",
              options: [
                { value: "readonly", label: "Read-only (GET, HEAD)" },
                { value: "readwrite", label: "Read & write" },
              ],
            },
          ],
        },
      },
      {
        id: "credentials",
        stage: "credentials",
        form: {
          title: "Add your OAuth client credentials",
          submitLabel: "Review & confirm",
          fields: [
            { type: "text", id: "clientId", label: "Client ID", required: false },
            {
              type: "secret",
              id: "credentialRef",
              label: "Client secret or OAuth client JSON",
              required: true,
              variant: "longText",
              persist: { name: "custom-oauth-client", kind: "credential-bundle", tags: ["custom-oauth", "oauth-client"] },
            },
          ],
        },
      },
    ],
  },
};

const NORMALIZED: CustomOAuthNormalizedConfig = {
  name: "YouTube Read-Only",
  authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
  tokenHost: "oauth2.googleapis.com",
  apiHost: "youtube.googleapis.com",
  apiPathPrefixes: ["/youtube/v3/"],
  requestedScopes: ["https://www.googleapis.com/auth/youtube.readonly"],
  access: "readonly",
  clientAuthMethod: "body",
};

function setupMocks(overrides: Record<string, unknown> = {}) {
  const table: Record<string, unknown> = {
    "connections.catalogue": { adapters: [CUSTOM_OAUTH_MANIFEST], signIn: { ready: true }, ownerAgentId: "main" },
    "connections.list": { connections: [] },
    "connections.vaultClients": {
      items: [{ id: "vault-existing-1", title: "Saved Google Web Client", kind: "credential-bundle", updatedAt: 100 }],
    },
    "connections.requirements": {
      callbackUrl: "https://me.test/oauth/custom-oauth/callback",
      guide: [
        {
          title: "Add this redirect URI to your OAuth app",
          copy: { label: "Callback URL", value: "https://me.test/oauth/custom-oauth/callback" },
        },
      ],
      normalized: NORMALIZED,
    },
    "connections.bindCustomOAuthClient": { credentialItemId: "bound-item-1", name: "YouTube Read-Only" },
    "connections.start": { connectionId: "state-1", authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=1" },
    "connections.status": { status: "pending" },
    "connections.disconnect": { status: "disconnected", remoteRevocation: "revoked" },
    "channels.status": { channelOrder: [], channelLabels: {}, channels: {}, channelAccounts: {} },
    ...overrides,
  };
  request.mockImplementation(async (method: string) =>
    table[method] instanceof Error
      ? { ok: false, error: { message: (table[method] as Error).message } }
      : { ok: true, payload: table[method] },
  );
}

describe("Custom OAuth on the Connections page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupMocks();
  });

  it("walks through Step 1 (default read-only), Step 2 capture, Review & Confirm, and locks endpoints into Vault with empty start options", async () => {
    captureVaultMaterial.mockResolvedValue({ persisted: { ref: { id: "captured-item-1" } } });
    render(
      <MemoryRouter initialEntries={["/admin/connections"]}>
        <ExternalConnections />
      </MemoryRouter>,
    );

    expect(await screen.findByText("Custom OAuth")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("radio", { name: "Read-only (GET, HEAD)" })).toHaveAttribute("aria-checked", "true");

    fireEvent.change(within(dialog).getByLabelText("Connection name"), { target: { value: "YouTube Read-Only" } });
    fireEvent.change(within(dialog).getByLabelText("Authorization URL"), {
      target: { value: "https://accounts.google.com/o/oauth2/v2/auth" },
    });
    fireEvent.change(within(dialog).getByLabelText("Token URL"), { target: { value: "https://oauth2.googleapis.com/token" } });
    fireEvent.change(within(dialog).getByLabelText("API base URL"), {
      target: { value: "https://youtube.googleapis.com/youtube/v3" },
    });
    fireEvent.change(within(dialog).getByLabelText("OAuth scopes"), {
      target: { value: "https://www.googleapis.com/auth/youtube.readonly" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));

    expect(await within(dialog).findByText("https://me.test/oauth/custom-oauth/callback")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Paste it instead" }));
    fireEvent.change(within(dialog).getByLabelText("Client secret or OAuth client JSON"), {
      target: { value: JSON.stringify({ web: { client_id: "cid-1", client_secret: "csec-1" } }) }, // secret-scan-ok: test fixture
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Review & confirm" }));

    // Review & Confirm displays every normalized endpoint, pinned host, trailing-slash target, scopes, and read-only badge.
    expect(await within(dialog).findByText("Confirm YouTube Read-Only")).toBeInTheDocument();
    expect(within(dialog).getByText("https://youtube.googleapis.com/youtube/v3/")).toBeInTheDocument();
    expect(within(dialog).getByText("https://oauth2.googleapis.com/token")).toBeInTheDocument();
    expect(within(dialog).getByText("https://www.googleapis.com/auth/youtube.readonly")).toBeInTheDocument();
    expect(within(dialog).getByText(/Read-only \(GET, HEAD\)/)).toBeInTheDocument();

    // Nothing captured or started until the owner clicks Confirm.
    expect(captureVaultMaterial).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm & continue to sign in" }));

    const link = await within(dialog).findByRole("link", { name: /Continue with Custom OAuth/ });
    expect(link).toHaveAttribute("href", "https://accounts.google.com/o/oauth2/v2/auth?state=1");

    expect(captureVaultMaterial).toHaveBeenCalledTimes(1);
    const capturedPayload = JSON.parse(String(captureVaultMaterial.mock.calls[0]?.[2])) as Record<string, unknown>;
    expect(capturedPayload).toMatchObject({
      clientId: "cid-1",
      clientSecret: "csec-1",
      config: NORMALIZED,
    });
    // Start takes zero endpoint/scope/access options (all locked in Vault).
    expect(request).toHaveBeenCalledWith("connections.start", {
      adapter: "custom-oauth",
      credentialItemId: "captured-item-1",
      options: {},
    });
    expect(JSON.stringify(request.mock.calls)).not.toContain("csec-1");
  });

  it("lets the owner pick an existing Vault client item in Step 2 and binds it via connections.bindCustomOAuthClient", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/connections"]}>
        <ExternalConnections />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Connect" }));
    const dialog = await screen.findByRole("dialog");

    fireEvent.change(within(dialog).getByLabelText("Connection name"), { target: { value: "YouTube Read-Only" } });
    fireEvent.change(within(dialog).getByLabelText("Authorization URL"), {
      target: { value: "https://accounts.google.com/o/oauth2/v2/auth" },
    });
    fireEvent.change(within(dialog).getByLabelText("Token URL"), { target: { value: "https://oauth2.googleapis.com/token" } });
    fireEvent.change(within(dialog).getByLabelText("API base URL"), {
      target: { value: "https://youtube.googleapis.com/youtube/v3/" },
    });
    fireEvent.change(within(dialog).getByLabelText("OAuth scopes"), {
      target: { value: "https://www.googleapis.com/auth/youtube.readonly" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));

    fireEvent.click(await within(dialog).findByRole("radio", { name: "Use existing Vault item" }));
    fireEvent.click(await within(dialog).findByRole("radio", { name: /Saved Google Web Client/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Review & confirm" }));

    expect(await within(dialog).findByText("Existing Vault item: Saved Google Web Client")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm & continue to sign in" }));

    await within(dialog).findByRole("link", { name: /Continue with Custom OAuth/ });
    expect(captureVaultMaterial).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledWith("connections.bindCustomOAuthClient", {
      sourceItemId: "vault-existing-1",
      config: NORMALIZED,
    });
    expect(request).toHaveBeenCalledWith("connections.start", {
      adapter: "custom-oauth",
      credentialItemId: "bound-item-1",
      options: {},
    });
  });

  it("renders connected custom OAuth rows with name, API target, access badge, Reconnect, and Disconnect", async () => {
    setupMocks({
      "connections.list": {
        connections: [
          {
            adapter: "custom-oauth",
            label: "Custom OAuth",
            displayName: "YouTube Read-Only",
            apiTarget: "youtube.googleapis.com/youtube/v3/",
            access: "readonly",
            revocationConfigured: true,
            connectionRef: { id: "conn-yt-1" },
            enabled: true,
            gives: [],
          },
        ],
      },
    });
    render(
      <MemoryRouter initialEntries={["/admin/connections"]}>
        <ExternalConnections />
      </MemoryRouter>,
    );

    expect(await screen.findByText("YouTube Read-Only")).toBeInTheDocument();
    expect(screen.getByText("youtube.googleapis.com/youtube/v3/ · Read-only")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    const confirm = await screen.findByRole("dialog");
    expect(within(confirm).getByText("Disconnect YouTube Read-Only?")).toBeInTheDocument();
    expect(within(confirm).getByText(/revoke the refresh token/i)).toBeInTheDocument();
    fireEvent.click(within(confirm).getByRole("button", { name: "Disconnect" }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("connections.disconnect", { adapter: "custom-oauth", itemId: "conn-yt-1" }),
    );
  });

  it("parses both bare client secrets and Google client JSON in buildCustomOAuthCapturePayload", () => {
    const bareValue = "plain-secret"; // secret-scan-ok: test fixture
    const fromBare = JSON.parse(
      buildCustomOAuthCapturePayload({ rawSecret: bareValue, clientId: "cid-plain", config: NORMALIZED }),
    );
    expect(fromBare).toMatchObject({ clientId: "cid-plain", clientSecret: bareValue, config: NORMALIZED });

    const fromGoogle = JSON.parse(
      buildCustomOAuthCapturePayload({
        rawSecret: JSON.stringify({ web: { client_id: "g-id", client_secret: "g-sec" } }), // secret-scan-ok: test fixture
        config: NORMALIZED,
      }),
    );
    expect(fromGoogle).toMatchObject({ clientId: "g-id", clientSecret: "g-sec", config: NORMALIZED });

    expect(() => buildCustomOAuthCapturePayload({ rawSecret: bareValue, config: NORMALIZED })).toThrow(
      /Client ID is required/,
    );
  });
});
