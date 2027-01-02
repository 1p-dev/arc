/** @vitest-environment jsdom */
// The vault field through the host (lane vault-field): the chat mount, the
// real surface, the real FormFlow and VaultField, the real `useChatSync`, a
// fake gateway and a stubbed `fetch` for the capture route. The card is the
// runtime's own form fixture holding one secret field. Pinned: the
// field receives its vault name from the binding path (never the component
// id) and `captureSecret` is called once with it; the submit stages the value
// on the capture route with the owner's ticket and waits for it before the
// press goes out; the press carries the ticket id and never the value; the
// DOM never holds the value after submit; a failed staging keeps the card open
// with the server's reason and sends nothing; a refused answer that carried a
// secret asks for it again.
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { useSyncExternalStore, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayRequestError } from "@/gateway/requestError";
import { GatewayContext } from "@/gateway/store";
import { useChatSync } from "@/hooks/useChatSync";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import { CHAT_LOADED_AT } from "./arrival";
import { resetCardRecordsForTest } from "./cardRecords";
import { UiCardEntry } from "./UiCardEntry";
import { readVaultTickets } from "./vaultCapture";

const mocks = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }));

const composer = vi.hoisted(() => ({
  current: null as { sessionKey: string; sendMessage: (...args: unknown[]) => Promise<void> } | null,
}));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({ useChatComposer: () => composer.current }));

const aui = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = { thread: { messages: [] as Array<Record<string, unknown>>, isRunning: false } };
  return {
    state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});
vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: typeof aui.state) => unknown) => useSyncExternalStore(aui.subscribe, () => selector(aui.state)),
}));

type RpcResponse = { ok: boolean; payload?: unknown; error?: unknown };

const SESSION_KEY = "agent:wanda:aa:local-chat";
const UI_ID = "ui_abcdefghijklmnopqrst";
const SECRET = "vault-field-ui-value-3c9e1f"; // secret-scan-ok: a test value, not a credential
const TICKET_ID = "vt_abcdefghijklmnopqrst";
const TICKET = `card:${TICKET_ID}.${"x".repeat(43)}`; // secret-scan-ok: a fixture ticket, never minted
const TOKEN = "vault-field-ui-token"; // secret-scan-ok: test fixture

const FIXTURES = path.resolve(__dirname, "../../../../../runtime/src/ui-cards/recipes/fixtures");
type Fixture = { spec: CardSpec; data: Record<string, unknown>; finalActions: string[] };
const SECRET_CARD = (JSON.parse(fs.readFileSync(path.join(FIXTURES, "fields.secret-persist.json"), "utf8")) as { expected: Fixture }).expected;

function record(extra: Partial<CardRecord> & { vaultTickets?: unknown } = {}): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: UI_ID,
    sessionKey: SESSION_KEY,
    projectId: null,
    title: "Server access",
    spec: SECRET_CARD.spec,
    data: SECRET_CARD.data,
    finalActions: SECRET_CARD.finalActions,
    wait: true,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: "wanda",
    notes: null,
    createdAt: "2026-10-08T00:00:00.000Z",
    updatedAt: "2026-10-08T00:00:00.000Z",
    answeredEntryId: null,
    vaultTickets: [{ name: "deploy_pw", path: "/__vault/deploy_pw", ticketId: TICKET_ID, ticket: TICKET, expiresAt: Date.now() + 3_600_000 }],
    ...extra,
  } as CardRecord;
}

class FakeGateway {
  status = "connected";
  error = null;
  httpBaseUrl = "mock://gateway";
  token = TOKEN;
  snapshot: { bootedAtMs?: number } | null = null;
  serverInfo = null;
  features: { methods: string[]; events: string[] } | null = { methods: ["chat.history.page", "ui.cards.get"], events: [] };
  card: CardRecord | null = record();
  agentResponse: RpcResponse = { ok: true, payload: { runId: "run-1" } };

  request = vi.fn(async (method: string, _params: Record<string, unknown>): Promise<RpcResponse> => {
    if (method === "chat.history.page") {
      return {
        ok: true,
        payload: { sessionId: "session-1", messages: [], hasMore: false, oldestSeq: null, latestSeq: 0, totalCount: 0, lineage: "lineage-1", throughSeq: 0, rev: "[]" },
      };
    }
    if (method === "chat.activity") {
      return { ok: true, payload: { status: null, activeRunId: null, sessionActivity: { state: "idle", active: false } } };
    }
    if (method === "agent") return this.agentResponse;
    if (method === "ui.cards.get") return { ok: true, payload: { card: this.card } };
    return { ok: true, payload: {} };
  });

  on() {
    return () => {};
  }
  subscribe() {
    return () => {};
  }
  onStatus() {
    return () => {};
  }
  calls(method: string): Record<string, unknown>[] {
    return this.request.mock.calls.filter(([name]) => name === method).map(([, params]) => params as Record<string, unknown>);
  }
}

function Harness({ children }: { children: ReactNode }) {
  const sync = useChatSync(SESSION_KEY, { agentId: "wanda" });
  composer.current = { sessionKey: SESSION_KEY, sendMessage: sync.sendMessage as never };
  return sync.isLoadingHistory ? null : <>{children}</>;
}

function mount(gateway: FakeGateway) {
  return render(
    <GatewayContext.Provider value={gateway as never}>
      <Harness>
        <UiCardEntry args={{ title: "Connect Stripe", components: [] }} toolCallId="call-1" result={JSON.stringify({ uiId: UI_ID, status: "waiting" })} isRunning={false} createdAt={new Date(CHAT_LOADED_AT - 60_000)} />
      </Harness>
    </GatewayContext.Provider>,
  );
}

/** A capture route the test answers by hand, so it can hold a staging open. */
function captureRoute() {
  const pending: Array<(response: { status: number; body: unknown }) => void> = [];
  const fetch = vi.fn(
    (_url: string, _init: RequestInit) =>
      new Promise((resolve) => {
        pending.push(({ status, body }) => resolve({ ok: status >= 200 && status < 300, status, json: async () => body }));
      }),
  );
  vi.stubGlobal("fetch", fetch);
  return {
    fetch,
    answer: (status: number, body: unknown) => {
      const next = pending.shift();
      if (!next) throw new Error("no staging is waiting");
      next({ status, body });
    },
  };
}

/** jsdom's Blob has no `text()`. */
function blobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

async function typeSecret() {
  const input = (await screen.findByLabelText("Server root password")) as HTMLInputElement;
  input.value = SECRET;
  fireEvent.input(input);
  return input;
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  mocks.toastError.mockReset();
  composer.current = null;
  resetCardRecordsForTest();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the host's vault wiring", () => {
  it("names the capture by the binding path, never the component id, and calls captureSecret once", async () => {
    const captureSecret = vi.fn(async () => ({}));
    render(<UiSurface card={record()} onAction={vi.fn()} captureSecret={captureSecret} readOnly={false} />); // secret-scan-ok: a spy
    // A field the host did not name would say it is not connected and refuse input.
    expect(screen.getByText("Goes straight to the vault. The agent never sees it.")).toBeInTheDocument();
    expect(screen.queryByText("Not connected to the vault yet.")).toBeNull();
    const input = await typeSecret();
    expect(input).toBeEnabled();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    expect(captureSecret).toHaveBeenCalledTimes(1);
    expect(captureSecret).toHaveBeenCalledWith({ name: "deploy_pw", value: SECRET, persist: expect.objectContaining({ name: "player-one-server-root" }) });
    expect(captureSecret).not.toHaveBeenCalledWith(expect.objectContaining({ name: "field-0" }));
  });

  it("reads only well-formed tickets off the record", () => {
    expect(readVaultTickets(record())).toHaveLength(1);
    expect(readVaultTickets(record({ vaultTickets: [{ name: "deploy_pw", ticketId: "nope", ticket: TICKET, expiresAt: 1 }] }))).toEqual([]);
    expect(readVaultTickets(record({ vaultTickets: [{ name: "deploy_pw", ticketId: TICKET_ID, ticket: "capture:abc", expiresAt: 1 }] }))).toEqual([]);
    expect(readVaultTickets(record({ vaultTickets: undefined }))).toEqual([]);
    expect(readVaultTickets(null)).toEqual([]);
  });
});

describe("the chat mount with a vault field", () => {
  it("stages on the capture route with the ticket, waits for it, then sends the ticket id and never the value", async () => {
    const gateway = new FakeGateway();
    const route = captureRoute();
    const { container } = mount(gateway);
    await typeSecret();
    fireEvent.click(screen.getByRole("checkbox"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    });

    expect(route.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = route.fetch.mock.calls[0];
    expect(url).toBe(`mock://gateway/__jobs__/vault/capture/${encodeURIComponent(TICKET)}?persist=1`);
    expect(init.method).toBe("PUT");
    expect(init.headers).toEqual({ Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/octet-stream" });
    expect(await blobText(init.body as Blob)).toBe(SECRET);
    // The value has left the DOM, and nothing is sent while the staging is open.
    expect(container.innerHTML).not.toContain(SECRET);
    expect(gateway.calls("agent")).toHaveLength(0);
    expect(container.querySelector('[data-ui-cards="mount"]')).toHaveAttribute("data-read-only", "true");

    await act(async () => {
      route.answer(200, { staged: { ticketId: TICKET_ID, name: "deploy_pw", expiresAt: Date.now() + 120_000 } });
    });
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(1));
    const sent = gateway.calls("agent")[0];
    expect(sent.uiResponse).toEqual({
      uiId: UI_ID,
      round: 1,
      revision: 1,
      action: "submit",
      values: { "__vault/deploy_pw": TICKET_ID },
      idempotencyKey: expect.any(String),
    });
    expect(JSON.stringify(gateway.request.mock.calls)).not.toContain(SECRET);
    expect(JSON.stringify(gateway.request.mock.calls)).not.toContain(TICKET);
    expect(String(sent.message)).not.toContain(TICKET_ID);
    expect(container.innerHTML).not.toContain(SECRET);
    // The field says it through its own region, and draws it for the eye.
    expect(await screen.findByText(/Stored in the vault/, { selector: '[role="status"]' })).toBeInTheDocument();
    // The drawn line enters only after the input's exit animation (AnimatePresence
    // mode="wait"), which can trail the status region on a slow runner.
    expect(await screen.findByText(/Stored in the vault/, { selector: ".uc-vault-saved" }, { timeout: 3000 })).toBeInTheDocument();
  });

  it("keeps the card open with the server's reason when staging fails, and sends nothing", async () => {
    const gateway = new FakeGateway();
    const route = captureRoute();
    const { container } = mount(gateway);
    await typeSecret();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    });
    expect(route.fetch.mock.calls[0][0]).not.toContain("persist=1");
    const reason = "This vault field's ticket has expired. Reload the card and enter the secret again.";
    await act(async () => {
      route.answer(410, { error: "ticket_expired", message: reason });
    });
    expect(await screen.findByText(reason)).toHaveAttribute("data-ui-cards", "refusal");
    expect(gateway.calls("agent")).toHaveLength(0);
    expect(container.querySelector('[data-ui-cards="mount"]')).toHaveAttribute("data-read-only", "false");
    // The field asks again, with its own line, and still holds nothing.
    const input = screen.getByLabelText("Server root password") as HTMLInputElement;
    expect(input).toBeEnabled();
    expect(input.value).toBe("");
    expect(screen.getByRole("alert")).toHaveTextContent("The vault did not take it. Enter it again.");
    expect(container.innerHTML).not.toContain(SECRET);

    // Pressed with the field still empty, the card sends nothing, though it calls the field optional.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    });
    expect(gateway.calls("agent")).toHaveLength(0);

    // Entering it again stages again and the answer goes out.
    await typeSecret();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    });
    await act(async () => {
      route.answer(200, { staged: { ticketId: TICKET_ID, name: "deploy_pw", expiresAt: Date.now() + 120_000 } });
    });
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(1));
    expect(route.fetch).toHaveBeenCalledTimes(2);
  });

  it("asks for the secret again when the answer that carried it is refused", async () => {
    const gateway = new FakeGateway();
    gateway.agentResponse = {
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: 'Credential name "player-one-server-root" is owned by agent bob; choose another name or have the owner rotate it.',
        details: { reason: "vault_refused", vault: "name_owned", uiId: UI_ID },
      },
    };
    const route = captureRoute();
    mount(gateway);
    await typeSecret();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    });
    await act(async () => {
      route.answer(200, { staged: { ticketId: TICKET_ID, name: "deploy_pw", expiresAt: Date.now() + 120_000 } });
    });
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(1));
    expect(await screen.findByText(/is owned by agent bob/)).toHaveAttribute("data-ui-cards", "refusal");
    // The runtime discarded what was staged: the field is an empty input again, not "stored".
    const input = (await screen.findByLabelText("Server root password")) as HTMLInputElement;
    expect(input).toBeEnabled();
    expect(input.value).toBe("");
    expect(screen.queryByText(/Stored in the vault/)).toBeNull();
  });

  it("asks for the secret again when the answer that carried it could not be sent, and a second press carries it", async () => {
    const gateway = new FakeGateway();
    const answer = gateway.request.getMockImplementation()!;
    gateway.request.mockImplementation(async (method, params) => {
      if (method === "agent") throw new GatewayRequestError("connection closed", "connection_lost");
      return answer(method, params);
    });
    const route = captureRoute();
    mount(gateway);
    const submit = async () => {
      await typeSecret();
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Submit" }));
      });
      await act(async () => {
        route.answer(200, { staged: { ticketId: TICKET_ID, name: "deploy_pw", expiresAt: Date.now() + 120_000 } });
      });
    };
    await submit();
    expect(await screen.findByText(/may not have arrived/)).toHaveAttribute("data-ui-cards", "refusal");
    const input = (await screen.findByLabelText("Server root password")) as HTMLInputElement;
    expect(input).toBeEnabled();
    expect(input.value).toBe("");
    expect(screen.queryByText(/Stored in the vault/)).toBeNull();

    gateway.request.mockImplementation(answer);
    const before = gateway.calls("agent").length;
    await submit();
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(before + 1));
    expect(gateway.calls("agent").at(-1)!.uiResponse).toMatchObject({ values: { "__vault/deploy_pw": TICKET_ID } });
  });

  it("keeps what was typed in the other fields when the answer that carried a secret is refused", async () => {
    const gateway = new FakeGateway();
    const form = SECRET_CARD.spec.components.map((c) => (c.id === "root" ? { ...c, id: "form" } : c));
    gateway.card = record({
      spec: {
        ...SECRET_CARD.spec,
        components: [
          { id: "root", component: "Column", children: ["account", "form"] },
          { id: "account", component: "TextField", label: "Account id", value: { path: "/answers/account" } },
          ...form,
        ],
      },
      data: { ...SECRET_CARD.data, answers: { account: "" } },
    });
    const message = "This chat can't take an answer with a secret right now, so it wasn't sent and your secret wasn't stored.";
    gateway.agentResponse = { ok: false, error: { code: "INVALID_REQUEST", message, details: { reason: "vault_refused", vault: "chat_busy", uiId: UI_ID } } };
    const route = captureRoute();
    mount(gateway);
    fireEvent.change(await screen.findByRole("textbox", { name: "Account id" }), { target: { value: "acct-typed" } });
    await typeSecret();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    });
    await act(async () => {
      route.answer(200, { staged: { ticketId: TICKET_ID, name: "deploy_pw", expiresAt: Date.now() + 120_000 } });
    });
    expect(await screen.findByText(message)).toHaveAttribute("data-ui-cards", "refusal");
    expect(((await screen.findByLabelText("Server root password")) as HTMLInputElement).value).toBe("");
    expect(screen.getByRole("textbox", { name: "Account id" })).toHaveValue("acct-typed");
    expect(JSON.stringify({ ...window.sessionStorage })).not.toContain(SECRET);
  });

  it("sends nothing until an optional secret is entered again, once the answer that carried it was refused", async () => {
    const gateway = new FakeGateway();
    gateway.agentResponse = { ok: false, error: { code: "INVALID_REQUEST", message: "Not now.", details: { reason: "vault_refused", vault: "chat_busy", uiId: UI_ID } } };
    const route = captureRoute();
    mount(gateway);
    const submit = () =>
      act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Submit" }));
      });
    const stage = () =>
      act(async () => {
        route.answer(200, { staged: { ticketId: TICKET_ID, name: "deploy_pw", expiresAt: Date.now() + 120_000 } });
      });
    await typeSecret();
    await submit();
    await stage();
    await screen.findByText("Not now.");
    expect(gateway.calls("agent")).toHaveLength(1);

    await submit();
    expect(await screen.findByText("Required")).toBeInTheDocument();
    // The reason stays under the card while the field asks.
    expect(screen.getByText("Not now.")).toHaveAttribute("data-ui-cards", "refusal");
    expect(gateway.calls("agent")).toHaveLength(1);

    gateway.agentResponse = { ok: true, payload: { runId: "run-2" } };
    await typeSecret();
    await submit();
    await stage();
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(2));
    expect(gateway.calls("agent")[1].uiResponse).toMatchObject({ values: { "__vault/deploy_pw": TICKET_ID } });
  });

  it("asks for the secret again only on the card it was refused on: once the card has changed, the field is optional as before", async () => {
    const gateway = new FakeGateway();
    gateway.agentResponse = { ok: false, error: { code: "INVALID_REQUEST", message: "Not now.", details: { reason: "vault_refused", vault: "chat_busy", uiId: UI_ID } } };
    const route = captureRoute();
    mount(gateway);
    await typeSecret();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    });
    // The agent changes the card; the read after the refusal finds its new revision.
    gateway.card = record({ revision: 2 });
    await act(async () => {
      route.answer(200, { staged: { ticketId: TICKET_ID, name: "deploy_pw", expiresAt: Date.now() + 120_000 } });
    });
    await waitFor(() => expect(gateway.calls("ui.cards.get")).toHaveLength(2));
    await act(async () => {});

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    });
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(2));
    expect(gateway.calls("agent")[1].uiResponse).toMatchObject({ revision: 2 });
    expect(screen.queryByText("Required")).toBeNull();
  });

  it("refuses to capture without a ticket: the field says the vault did not take it and nothing is posted", async () => {
    const gateway = new FakeGateway();
    gateway.card = record({ vaultTickets: undefined });
    const route = captureRoute();
    mount(gateway);
    await typeSecret();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    });
    expect(route.fetch).not.toHaveBeenCalled();
    expect(await screen.findByText(/cannot reach the vault right now/)).toHaveAttribute("data-ui-cards", "refusal");
    expect(gateway.calls("agent")).toHaveLength(0);
  });
});

/** jsdom's Blob has no `arrayBuffer()` either: the body's bytes, as the capture route would read them. */
function blobBytes(blob: Blob): Promise<number[]> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve([...new Uint8Array(reader.result as ArrayBuffer)]);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

// The long vault field (VaultField variant longText): a key of several lines, pasted, goes the same way as a one-line
// secret, and reaches the capture route as the bytes that were pasted (operator, 2026-10-20).
describe("the chat mount with a long vault field", () => {
  it("stages a pasted key on the capture route byte for byte, and the press carries only the ticket id", async () => {
    // A throwaway key made for this run alone.
    const pem = String(generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }));
    const body = pem.split("\n")[1];
    const gateway = new FakeGateway();
    gateway.card = record({
      spec: { ...SECRET_CARD.spec, components: SECRET_CARD.spec.components.map((c) => (c.component === "VaultField" ? { ...c, variant: "longText" } : c)) },
    });
    const route = captureRoute();
    const { container } = mount(gateway);
    const target = await screen.findByLabelText("Server root password");
    expect(target.tagName).toBe("TEXTAREA");
    fireEvent.paste(target, { clipboardData: { getData: (type: string) => (type === "text/plain" ? pem : ""), files: [] } });
    expect(container.innerHTML).not.toContain(body);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    });

    expect(route.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = route.fetch.mock.calls[0];
    expect(url).toBe(`mock://gateway/__jobs__/vault/capture/${encodeURIComponent(TICKET)}`);
    expect(await blobBytes(init.body as Blob)).toEqual([...new TextEncoder().encode(pem)]);
    await act(async () => {
      route.answer(200, { staged: { ticketId: TICKET_ID, name: "deploy_pw", expiresAt: Date.now() + 120_000 } });
    });
    await waitFor(() => expect(gateway.calls("agent")).toHaveLength(1));
    expect(gateway.calls("agent")[0].uiResponse).toMatchObject({ values: { "__vault/deploy_pw": TICKET_ID } });
    expect(JSON.stringify(gateway.request.mock.calls)).not.toContain(body);
    expect(container.innerHTML).not.toContain(body);
  });
});

// Operator ruling, 2026-10-20 (security review of lane card-secret-block, note 1): in a hosted A2A chat or a jailed
// agent's chat the runtime issues no ticket and says `secretsRefused`; the field takes no value, says why, and an
// optional one lets the card be answered without it. The one-line and the long field alike.
describe("the chat mount in a chat that takes no secret", () => {
  it.each([["one-line", undefined], ["long", "longText"]])(
    "draws the %s vault field with no control, says why, and sends the answer without it",
    async (_shape, variant) => {
      const gateway = new FakeGateway();
      gateway.card = record({
        vaultTickets: undefined,
        secretsRefused: true,
        spec: { ...SECRET_CARD.spec, components: SECRET_CARD.spec.components.map((c) => (c.component === "VaultField" && variant ? { ...c, variant } : c)) },
      });
      const route = captureRoute();
      const { container } = mount(gateway);
      expect(await screen.findByText("Secrets can't be entered in this chat.")).toBeInTheDocument();
      const field = container.querySelector('[data-view="VaultField"]') as HTMLElement;
      expect(field.querySelector("input, textarea, button")).toBeNull();
      expect(screen.queryByText("Goes straight to the vault. The agent never sees it.")).toBeNull();
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Submit" }));
      });
      await waitFor(() => expect(gateway.calls("agent")).toHaveLength(1));
      expect(route.fetch).not.toHaveBeenCalled();
      const values = (gateway.calls("agent")[0].uiResponse as { values?: Record<string, unknown> }).values ?? {};
      expect(Object.keys(values).some((key) => key.startsWith("__vault/"))).toBe(false);
    },
  );
});
