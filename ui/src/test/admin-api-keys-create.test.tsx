/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Creating an API key, end to end (#666).
 *
 * The runtime generated and returned the one-time secret correctly the whole
 * time; the page read it out of a field that has never existed (`key.token`),
 * so every creation reported "The runtime did not return a key" while the
 * record persisted and appeared in the list a moment later. Nothing covered
 * this path, which is how a contract mismatch stayed invisible in a green
 * suite: the page's own response type was the only statement of the shape, and
 * it was wrong.
 *
 * So this suite drives the real dialog against the runtime's REAL payload, and
 * anchors that payload to the handler that produces it.
 */

/**
 * The runtime's answer to `apikeys.create`: the plaintext token TOP-LEVEL,
 * beside the redacted record (and, for a harness key, the contact it speaks as).
 * Source of truth: runtime/src/gateway/server-methods/api-keys.ts ->
 * `respond(true, { record, token, ...contactId })`,
 * held there by runtime/src/gateway/server-methods/api-keys.test.ts
 * ("returns the plaintext token once, a redacted record, and broadcasts").
 * The anchor test at the bottom of this file fails if that moves.
 */
const GATEWAY_HANDLER = "runtime/src/gateway/server-methods/api-keys.ts";
const GATEWAY_CREATE_RESPOND =
  "respond(true, { record, token, ...(record.contactId ? { contactId: record.contactId } : {}) }, undefined);";

const TOKEN = "ek_live_abc123def456ghi789";

const state = vi.hoisted(() => ({
  keys: [] as Array<Record<string, unknown>>,
  createResponse: null as { ok: boolean; payload?: unknown; error?: { message: string } } | null,
  createParams: null as Record<string, unknown> | null,
}));

const mocks = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  writeText: vi.fn(async () => undefined),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({
    request: vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "apikeys.list") return { ok: true, payload: { keys: state.keys } };
      if (method === "apikeys.create") {
        state.createParams = params;
        return state.createResponse;
      }
      return { ok: true, payload: {} };
    }),
    on: () => () => undefined,
  }),
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/gateway/jobsApi", () => ({
  useApiKeyUsage: () => ({ data: null, loading: false, error: null, refetch: vi.fn() }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: () => undefined,
}));

vi.mock("@/site-assist/AssistPrompt", () => ({
  AssistExplainButton: () => null,
}));

vi.mock("sonner", () => ({
  toast: { error: mocks.toastError, success: mocks.toastSuccess },
}));

import ApiKeys from "@/pages/ApiKeys";

/** A redacted record exactly as `apikeys.list` and `apikeys.create` return one. */
function record(overrides: Record<string, unknown> = {}) {
  return {
    id: "ak_new",
    name: "Partner app",
    keyPrefix: TOKEN.slice(0, 12),
    scopes: ["completions"],
    createdAt: Date.now(),
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
    useCount: 0,
    storePreview: false,
    ...overrides,
  };
}

/** Open the dialog, name the key, submit. The real caller, not a helper. */
async function createKey(name = "Partner app") {
  render(
    <MemoryRouter>
      <ApiKeys />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole("button", { name: /new api key/i }));
  fireEvent.change(await screen.findByPlaceholderText(/my cli tool/i), {
    target: { value: name },
  });
  fireEvent.click(screen.getByRole("button", { name: /^create key$/i }));
}

beforeEach(() => {
  state.keys = [];
  state.createParams = null;
  // The shape the runtime actually sends.
  state.createResponse = { ok: true, payload: { record: record(), token: TOKEN } };
  mocks.toastError.mockClear();
  mocks.toastSuccess.mockClear();
  mocks.writeText.mockClear();
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: { writeText: mocks.writeText },
  });
});

afterEach(() => {
  cleanup();
});

describe("Admin > API keys: creating one", () => {
  it("shows the one-time secret the runtime returned", async () => {
    await createKey();

    // The show-once dialog, with the secret in the field built to hold it.
    expect(await screen.findByDisplayValue(TOKEN)).toBeTruthy();
    expect(screen.getByText(/copy it now/i)).toBeTruthy();
    // #666: this was the only thing the operator ever saw.
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("hands that secret to the copy button, which is the whole point of showing it once", async () => {
    await createKey();
    await screen.findByDisplayValue(TOKEN);

    fireEvent.click(screen.getByTitle("Copy key"));

    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith(TOKEN));
  });

  it("titles the dialog with the name the runtime stored, not the one that was typed", async () => {
    // The runtime is the authority on what the key is called: it canonicalises
    // the name (a trim today) and the record it returns is what `apikeys.list`
    // will show from here on. Reading the typed string instead would leave the
    // dialog naming a key that does not exist under that name. Constructed
    // divergence, because the two trims agree today and a pin that cannot fail
    // proves nothing -- revert the page to the typed name and this one goes red.
    state.createResponse = {
      ok: true,
      payload: { record: record({ name: "partner-app" }), token: TOKEN },
    };
    await createKey("Partner app");

    expect(await screen.findByText(/Key created: partner-app/)).toBeTruthy();
  });

  it("still refuses a response with no token, rather than opening an empty dialog", async () => {
    // The control for the assertions above: the "did not return a key" path is
    // real and must survive: it just was not the path a healthy runtime takes.
    state.createResponse = { ok: true, payload: { record: record() } };
    await createKey();

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("The runtime did not return a key."),
    );
    expect(screen.queryByText(/copy it now/i)).toBeNull();
  });

  it("sends the name the operator typed, trimmed", async () => {
    // A double that answers a constant regardless of input hides the other
    // half of the contract; assert on what the page asked for too.
    await createKey("  Partner app  ");

    await screen.findByDisplayValue(TOKEN);
    expect(state.createParams).toEqual({ name: "Partner app" });
  });
});

describe("the mocked payload is the runtime's, not a guess", () => {
  it("is anchored to the handler, so a contract change is discoverable from here", () => {
    // #666 existed because nothing on the UI side could see the runtime's
    // shape. A UI unit test cannot run the handler, so it reads it: if
    // `apikeys.create` stops answering `{ record, token }` at the top level,
    // this fails beside the mock that would otherwise quietly go stale.
    const path = resolve(process.cwd(), "..", GATEWAY_HANDLER);
    expect(
      existsSync(path),
      `${GATEWAY_HANDLER} has moved -- re-point this anchor and the comment above at its new home`,
    ).toBe(true);

    const handler = readFileSync(path, "utf8");
    expect(handler.length).toBeGreaterThan(0);
    expect(handler).toContain('"apikeys.create"');
    expect(handler).toContain(GATEWAY_CREATE_RESPOND);
  });
});
