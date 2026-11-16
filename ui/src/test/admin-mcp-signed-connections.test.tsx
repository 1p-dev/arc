/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MCP_PAGE_PATH } from "@/lib/harnessConnect";
import { MEME_DESTINATION_PRESET, SIGNED_REQUESTS_METHODS } from "@/lib/signed-requests";

/**
 * Signed connections on Admin > Communications > MCP: this installation's
 * public identity, which the operator gives a service such as Meme, and the
 * services it signs requests to, each with its bound MCP server.
 *
 * Driven through the real page against the runtime's payload shape: every
 * `signedRequests.*` call answers `{ instance, destinations, profiles }`, and a
 * refusal is an ordinary error frame whose message the page shows.
 */

const KEY_ID = "3fa9".repeat(16);
const PUBLIC_KEY = "Qm9vdHN0cmFwLXB1YmxpYy1rZXktZm9yLXRlc3RzMDE";

type Destination = {
  id: string;
  label: string;
  origin: string;
  pathPrefixes: string[];
  profile: string;
  enabled: boolean;
  mcpServers: Array<{ name: string; url: string }>;
};

const state = vi.hoisted(() => ({
  instance: {} as Record<string, unknown>,
  destinations: [] as Destination[],
  calls: [] as Array<{ method: string; params: Record<string, unknown> }>,
  refuse: {} as Record<string, string>,
}));
const mocks = vi.hoisted(() => ({
  writeText: vi.fn(async (_text: string) => undefined),
  toastError: vi.fn(),
}));

function meme(overrides: Partial<Destination> = {}): Destination {
  return {
    id: "meme",
    label: "Meme",
    origin: "https://us.meme.1p.dev",
    pathPrefixes: ["/owner/", "/v1/"],
    profile: "meme-owner-v1",
    enabled: true,
    mcpServers: [{ name: "meme", url: "https://us.meme.1p.dev/owner/mcp" }],
    ...overrides,
  };
}

// One client for the page's whole life, as the app's context gives it. The
// writes apply to `state` the way the runtime applies them to the config.
vi.mock("@/gateway/hooks", () => {
  const status = () => ({ instance: state.instance, destinations: state.destinations, profiles: ["meme-owner-v1"] });
  const client = {
    httpBaseUrl: "",
    request: vi.fn(async (method: string, params: Record<string, unknown>) => {
      state.calls.push({ method, params });
      if (state.refuse[method]) return { ok: false, error: { code: "INVALID_REQUEST", message: state.refuse[method] } };
      if (method === "signedRequests.status") return { ok: true, payload: status() };
      if (method === "signedRequests.destination.set") {
        const { mcpPath, ...fields } = params as Omit<Destination, "mcpServers"> & { mcpPath?: string | null };
        const before = state.destinations.find((row) => row.id === fields.id);
        const mcpServers =
          mcpPath === undefined
            ? (before?.mcpServers ?? [])
            : mcpPath
              ? [{ name: fields.id, url: new URL(mcpPath, fields.origin).toString() }]
              : [];
        state.destinations = [...state.destinations.filter((row) => row.id !== fields.id), { ...fields, mcpServers }];
        return { ok: true, payload: status() };
      }
      if (method === "signedRequests.destination.remove") {
        state.destinations = state.destinations.filter((row) => row.id !== params.id);
        return { ok: true, payload: status() };
      }
      if (method === "apikeys.list") return { ok: true, payload: { keys: [] } };
      return { ok: true, payload: {} };
    }),
    on: () => () => undefined,
  };
  return { useGateway: () => client, useGatewayStatus: () => ({ status: "connected" }) };
});

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: () => undefined,
}));

vi.mock("@/site-assist/AssistPrompt", () => ({
  AssistExplainButton: () => null,
}));

vi.mock("sonner", () => ({ toast: { error: mocks.toastError, success: vi.fn() } }));

import Mcp from "@/pages/Mcp";

/** The MCP page on its Signed connections tab, or at another address into the page. */
function renderPage(path = `${MCP_PAGE_PATH}/signed-connections`) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Mcp />
    </MemoryRouter>,
  );
}

function callsTo(method: string) {
  return state.calls.filter((call) => call.method === method);
}

/** The value an identity row shows. */
function identityValue(label: string): string {
  return document.querySelector(`[data-signed-identity-value="${label}"]`)?.textContent ?? "";
}

/** Add connection opens the form in the tab, at the top of the list. */
async function openAddForm() {
  fireEvent.click(await screen.findByRole("button", { name: "Add connection" }));
  return screen.findByRole("form", { name: "Add a signed connection" });
}

/** The state tag a destination's row shows. */
function stateOf(id: string): string {
  return document.querySelector(`[data-signed-destination="${id}"] [data-signed-state]`)?.textContent ?? "";
}

beforeEach(() => {
  state.instance = { keyId: KEY_ID, publicKey: PUBLIC_KEY };
  state.destinations = [];
  state.calls = [];
  state.refuse = {};
  mocks.writeText.mockClear();
  mocks.toastError.mockClear();
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: { writeText: mocks.writeText },
  });
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("this installation's identity", () => {
  it("shows the key ID and public key with copy buttons, and says they are for the service", async () => {
    renderPage();
    await screen.findByRole("button", { name: "Copy Key ID" });
    expect(screen.getByRole("heading", { name: "Signed connections" })).toBeTruthy();
    expect(identityValue("Key ID")).toBe(KEY_ID);
    expect(identityValue("Public key")).toBe(PUBLIC_KEY);
    expect(screen.getByText(/Give both to the service so it can link this installation to your account/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Copy Key ID" }));
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith(KEY_ID));
    fireEvent.click(screen.getByRole("button", { name: "Copy Public key" }));
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith(PUBLIC_KEY));
    expect(callsTo(SIGNED_REQUESTS_METHODS.status)).toEqual([{ method: "signedRequests.status", params: {} }]);
  });

  it("says when the identity could not be read, and offers nothing to copy", async () => {
    state.instance = { unavailable: true };
    renderPage();
    await screen.findByText(/identity could not be read/);
    expect(screen.queryByRole("button", { name: "Copy Key ID" })).toBeNull();
  });

  it("marks an enabled service as not signing while the identity cannot be read", async () => {
    state.instance = { unavailable: true };
    state.destinations = [meme()];
    renderPage();
    await screen.findByText(/identity could not be read/);
    expect(stateOf("meme")).toBe("Not signing");
  });
});

describe("adding a destination", () => {
  it("fills Meme from its button and saves exactly that, then draws the answer", async () => {
    renderPage();
    const form = await openAddForm();
    fireEvent.click(within(form).getByRole("button", { name: "Meme" }));
    expect((within(form).getByLabelText("ID") as HTMLInputElement).value).toBe("meme");
    expect((within(form).getByLabelText("Origin") as HTMLInputElement).value).toBe("https://us.meme.1p.dev");
    expect((within(form).getByLabelText("MCP server path") as HTMLInputElement).value).toBe("/owner/mcp");
    expect(within(form).getByRole("switch", { name: "Enabled" }).getAttribute("aria-checked")).toBe("true");

    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("form")).toBeNull());
    expect(callsTo(SIGNED_REQUESTS_METHODS.set)).toEqual([
      {
        method: "signedRequests.destination.set",
        params: {
          id: "meme",
          label: "Meme",
          origin: "https://us.meme.1p.dev",
          pathPrefixes: ["/owner/", "/v1/"],
          profile: "meme-owner-v1",
          enabled: true,
          mcpPath: "/owner/mcp",
        },
      },
    ]);
    const row = document.querySelector('[data-signed-destination="meme"]') as HTMLElement;
    expect(row.textContent).toContain("https://us.meme.1p.dev");
    expect(row.textContent).toContain("https://us.meme.1p.dev/owner/mcp");
    expect(MEME_DESTINATION_PRESET.pathPrefixes).toEqual(["/owner/", "/v1/"]);
  });

  it("reads allowed paths separated by commas or lines, and sends no MCP path when none was given", async () => {
    renderPage();
    const form = await openAddForm();
    fireEvent.change(within(form).getByLabelText("ID"), { target: { value: "partner" } });
    fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "Partner" } });
    fireEvent.change(within(form).getByLabelText("Origin"), { target: { value: "https://api.partner.example" } });
    fireEvent.change(within(form).getByLabelText("Allowed paths"), { target: { value: " /a/, /b/\n\n/c/ " } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(callsTo(SIGNED_REQUESTS_METHODS.set)).toHaveLength(1));
    const params = callsTo(SIGNED_REQUESTS_METHODS.set)[0].params;
    expect(params.pathPrefixes).toEqual(["/a/", "/b/", "/c/"]);
    expect("mcpPath" in params).toBe(false);
  });

  it("shows the runtime's refusal in the form and keeps what was typed", async () => {
    state.refuse[SIGNED_REQUESTS_METHODS.set] = "The origin must be an https origin such as https://us.meme.1p.dev, with no path.";
    renderPage();
    const form = await openAddForm();
    fireEvent.click(within(form).getByRole("button", { name: "Meme" }));
    fireEvent.change(within(form).getByLabelText("Origin"), { target: { value: "http://us.meme.1p.dev/x" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    expect((await within(form).findByRole("alert")).textContent).toBe(state.refuse[SIGNED_REQUESTS_METHODS.set]);
    expect((within(form).getByLabelText("ID") as HTMLInputElement).value).toBe("meme");
    expect(document.querySelector("[data-signed-destination]")).toBeNull();
  });
});

describe("the add and edit form, in the tab", () => {
  it("opens over nothing: Add puts the form at the top of the tab, and Cancel closes it with nothing written", async () => {
    state.destinations = [meme()];
    renderPage();
    const form = await openAddForm();
    expect(screen.queryByRole("dialog")).toBeNull();
    // The header's Add would only repeat the open form.
    expect(screen.queryByRole("button", { name: "Add connection" })).toBeNull();
    expect(document.activeElement).toBe(within(form).getByLabelText("ID"));
    fireEvent.click(within(form).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("form")).toBeNull();
    expect(callsTo(SIGNED_REQUESTS_METHODS.set)).toEqual([]);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add connection" })));
  });

  it("closes on Escape, and puts the focus back on the row's Edit", async () => {
    state.destinations = [meme()];
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Meme" }));
    const form = await screen.findByRole("form", { name: "Edit Meme" });
    expect(document.activeElement).toBe(within(form).getByLabelText("Name"));
    fireEvent.keyDown(within(form).getByLabelText("Name"), { key: "Escape" });
    expect(screen.queryByRole("form")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit Meme" })));
  });
});

describe("a destination's row", () => {
  it("says Signing while it is on and Off once the operator turns it off", async () => {
    state.destinations = [meme(), meme({ id: "partner", label: "Partner", enabled: false, mcpServers: [] })];
    renderPage();
    await screen.findByRole("switch", { name: "Meme enabled" });
    expect(stateOf("meme")).toBe("Signing");
    expect(stateOf("partner")).toBe("Off");
    expect(document.querySelector('[data-signed-destination="partner"]')?.textContent).toContain("MCP serverNone");
  });

  it("turns it off by sending the same fields with enabled false, leaving its MCP server be", async () => {
    state.destinations = [meme()];
    renderPage();
    fireEvent.click(await screen.findByRole("switch", { name: "Meme enabled" }));
    await waitFor(() => expect(callsTo(SIGNED_REQUESTS_METHODS.set)).toHaveLength(1));
    const params = callsTo(SIGNED_REQUESTS_METHODS.set)[0].params;
    expect(params).toEqual({
      id: "meme",
      label: "Meme",
      origin: "https://us.meme.1p.dev",
      pathPrefixes: ["/owner/", "/v1/"],
      profile: "meme-owner-v1",
      enabled: false,
    });
    expect("mcpPath" in params).toBe(false);
    await waitFor(() => expect(screen.getByRole("switch", { name: "Meme enabled" }).getAttribute("aria-checked")).toBe("false"));
  });

  it("shows a refused switch as a toast with the runtime's words", async () => {
    state.destinations = [meme()];
    state.refuse[SIGNED_REQUESTS_METHODS.set] = "Not changed: another process was writing the config at the same time. Try again.";
    renderPage();
    fireEvent.click(await screen.findByRole("switch", { name: "Meme enabled" }));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(state.refuse[SIGNED_REQUESTS_METHODS.set]));
    expect(screen.getByRole("switch", { name: "Meme enabled" }).getAttribute("aria-checked")).toBe("true");
  });

  it("edits with the ID fixed and the bound MCP path filled in, and removes the server when the path is cleared", async () => {
    state.destinations = [meme()];
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Meme" }));
    const form = await screen.findByRole("form", { name: "Edit Meme" });
    // In place: the form is in the row's own place in the list, not over the page.
    expect(form.closest('[data-signed-destination="meme"]')).not.toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((within(form).getByLabelText("ID") as HTMLInputElement).readOnly).toBe(true);
    expect((within(form).getByLabelText("Allowed paths") as HTMLTextAreaElement).value).toBe("/owner/\n/v1/");
    const path = within(form).getByLabelText("MCP server path") as HTMLInputElement;
    expect(path.value).toBe("/owner/mcp");

    fireEvent.change(path, { target: { value: "" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("form")).toBeNull());
    expect(callsTo(SIGNED_REQUESTS_METHODS.set)[0].params).toMatchObject({ id: "meme", mcpPath: null });
    expect(document.querySelector('[data-signed-destination="meme"] [data-signed-mcp-server]')).toBeNull();
  });

  it("asks before removing, and removes only once confirmed", async () => {
    state.destinations = [meme()];
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Remove Meme" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText("Remove Meme?")).toBeTruthy();
    expect(within(confirm).getByText(/stops signing requests to https:\/\/us\.meme\.1p\.dev, and its MCP server/)).toBeTruthy();
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(callsTo(SIGNED_REQUESTS_METHODS.remove)).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Remove Meme" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(callsTo(SIGNED_REQUESTS_METHODS.remove)).toEqual([{ method: "signedRequests.destination.remove", params: { id: "meme" } }]);
    expect(document.querySelector("[data-signed-destination]")).toBeNull();
    expect(screen.getByText("No signed connections yet")).toBeTruthy();
  });
});

describe("a status that cannot be read", () => {
  it("shows the runtime's message where the section would be, with nothing to add to", async () => {
    state.refuse[SIGNED_REQUESTS_METHODS.status] = "missing scope: operator.read";
    renderPage();
    expect((await screen.findByRole("alert")).textContent).toBe("missing scope: operator.read");
    expect(screen.queryByRole("button", { name: "Add connection" })).toBeNull();
  });

  it("reads once more on Try again, and draws what it answers", async () => {
    state.refuse[SIGNED_REQUESTS_METHODS.status] = "Not read: the config was being written. Try again.";
    state.destinations = [meme()];
    renderPage();
    await screen.findByRole("alert");
    const before = callsTo(SIGNED_REQUESTS_METHODS.status).length;
    delete state.refuse[SIGNED_REQUESTS_METHODS.status];
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(document.querySelector('[data-signed-destination="meme"]')).not.toBeNull());
    expect(callsTo(SIGNED_REQUESTS_METHODS.status).length - before).toBe(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("the method names", () => {
  // The UI cannot import across the wire; this pins its copy to the runtime's.
  it("are the ones the runtime registers", () => {
    const source = readFileSync("../runtime/src/gateway/server-methods/signed-requests.ts", "utf8");
    const body = /export const SIGNED_REQUESTS_METHODS = \{([\s\S]*?)\n\}/.exec(source)?.[1] ?? "";
    const runtime = Object.fromEntries([...body.matchAll(/^\s*(\w+): "([^"]*)",$/gm)].map((match) => [match[1], match[2]]));
    expect(runtime).toEqual({ ...SIGNED_REQUESTS_METHODS });
  });
});
