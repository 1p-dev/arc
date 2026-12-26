/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
const POOLS_HANDLER = "runtime/src/gateway/server-methods/pools.ts";
const GATEWAY_CREATE_RESPOND =
  "respond(true, { record, token, ...(record.contactId ? { contactId: record.contactId } : {}) }, undefined);";
const GATEWAY_UPDATE_RESPOND = "respond(true, { record: updated.record }, undefined);";

const TOKEN = "ek_live_abc123def456ghi789";

const state = vi.hoisted(() => ({
  keys: [] as Array<Record<string, unknown>>,
  pools: [] as Array<Record<string, unknown>>,
  poolsListHandler: null as null | (() => Promise<{ ok: boolean; payload?: unknown; error?: { message: string } }>),
  listeners: new Map<string, Set<() => void>>(),
  models: [] as Array<{ id: string; provider: string; name: string }>,
  createResponse: null as { ok: boolean; payload?: unknown; error?: { message: string } } | null,
  createParams: null as Record<string, unknown> | null,
  updateCalls: [] as Array<Record<string, unknown>>,
  updateError: null as string | null,
  ownerCalls: [] as Array<Record<string, unknown>>,
}));

const mocks = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  writeText: vi.fn(async () => undefined),
}));

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => false,
}));

vi.mock("@/components/ProviderLogo", () => ({
  ProviderLogo: () => null,
}));

vi.mock("@/gateway/hooks", () => {
  const client = {
    request: vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "apikeys.list") return { ok: true, payload: { keys: state.keys } };
      if (method === "pools.list") {
        if (state.poolsListHandler) {
          return state.poolsListHandler();
        }
        return {
          ok: true,
          payload: {
            pools:
              state.pools.length > 0
                ? state.pools
                : [{ id: "default", name: "Default Pool", isDefault: true, accountOrder: [], accountCount: 1, readyCount: 1 }],
            defaultPoolId: "default",
            agentPools: {},
          },
        };
      }
      if (method === "models.list") return { ok: true, payload: { models: state.models } };
      if (method === "apikeys.create") {
        state.createParams = params;
        return state.createResponse;
      }
      if (method === "apikeys.update") {
        state.updateCalls.push(params);
        if (state.updateError) {
          return { ok: false, error: { message: state.updateError } };
        }
        const id = String(params.id ?? "");
        state.keys = state.keys.map((k) =>
          k.id === id
            ? {
                ...k,
                ...(params.poolId !== undefined ? { poolId: params.poolId } : {}),
                ...(params.allowedModels !== undefined ? { allowedModels: params.allowedModels } : {}),
              }
            : k,
        );
        const updated = state.keys.find((k) => k.id === id);
        return { ok: true, payload: { record: updated } };
      }
      if (method === "apikeys.setOwner") {
        state.ownerCalls.push(params);
        const id = String(params.id ?? "");
        const owner = params.owner === true;
        state.keys = state.keys.map((k) =>
          k.id === id ? { ...k, scopes: owner ? ["completions", "completions.owner"] : ["completions"] } : k,
        );
        const updated = state.keys.find((k) => k.id === id);
        return { ok: true, payload: { record: updated } };
      }
      return { ok: true, payload: {} };
    }),
    on: (event: string, cb: () => void) => {
      const set = state.listeners.get(event) ?? new Set();
      set.add(cb);
      state.listeners.set(event, set);
      return () => {
        set.delete(cb);
      };
    },
  };
  return {
    useGateway: () => client,
    useGatewayStatus: () => ({ status: "connected" }),
  };
});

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
  state.pools = [];
  state.poolsListHandler = null;
  state.listeners.clear();
  state.models = [];
  state.createParams = null;
  state.updateCalls = [];
  state.updateError = null;
  state.ownerCalls = [];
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
    expect(handler).toContain('"apikeys.update"');
    expect(handler).toContain(GATEWAY_UPDATE_RESPOND);

    const poolsPath = resolve(process.cwd(), "..", POOLS_HANDLER);
    expect(existsSync(poolsPath)).toBe(true);
    const poolsHandler = readFileSync(poolsPath, "utf8");
    expect(poolsHandler).toContain("apiKeyCount: number");
  });
});

describe("Admin > API keys: pool binding and allowed models", () => {
  const MULTI_POOLS = [
    { id: "default", name: "Default Pool", isDefault: true, accountOrder: ["a1"], accountCount: 1, readyCount: 1, apiKeyCount: 0 },
    { id: "pool-1p", name: "1p", isDefault: false, accountOrder: ["a2", "a3"], accountCount: 2, readyCount: 2, apiKeyCount: 1 },
    { id: "pool-g1", name: "G1", isDefault: false, accountOrder: ["a4"], accountCount: 1, readyCount: 1, apiKeyCount: 0 },
    {
      id: "pool-legacy",
      name: "Legacy batch",
      isDefault: false,
      accountOrder: ["a5"],
      disabledKinds: { chat: true },
      accountCount: 1,
      readyCount: 1,
      apiKeyCount: 1,
    },
  ];

  const MODELS = [
    { id: "claude-sonnet-4-5", provider: "anthropic", name: "Claude Sonnet 4.5" },
    { id: "claude-haiku-4-5", provider: "anthropic", name: "Claude Haiku 4.5" },
    { id: "gpt-5-mini", provider: "openai", name: "GPT-5 mini" },
  ];

  it("creates a key bound to a chosen pool and allowed models", async () => {
    state.pools = MULTI_POOLS;
    state.models = MODELS;

    render(
      <MemoryRouter>
        <ApiKeys />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /new api key/i }));
    const dialog = await screen.findByRole("dialog");

    fireEvent.change(within(dialog).getByPlaceholderText(/my cli tool/i), {
      target: { value: "1p-only backend" },
    });

    // Pick pool "1p"
    fireEvent.click(within(dialog).getByRole("button", { name: /account pool for this key/i }));
    fireEvent.click(await screen.findByRole("option", { name: /1p/i }));

    // Pick two allowed models
    fireEvent.click(within(dialog).getByRole("button", { name: /allowed models/i }));
    fireEvent.click(await screen.findByRole("option", { name: /claude sonnet 4\.5/i }));
    fireEvent.click(await screen.findByRole("option", { name: /claude haiku 4\.5/i }));

    fireEvent.click(within(dialog).getByRole("button", { name: /^create key$/i }));

    await screen.findByDisplayValue(TOKEN);
    expect(state.createParams).toEqual({
      name: "1p-only backend",
      poolId: "pool-1p",
      allowedModels: ["anthropic/claude-sonnet-4-5", "anthropic/claude-haiku-4-5"],
    });
  });

  it("hides pool and model clutter on single-pool installs when keys are unbound", async () => {
    state.pools = [{ id: "default", name: "Default Pool", isDefault: true, accountOrder: ["a1"], accountCount: 1, readyCount: 1 }];
    state.keys = [record({ id: "ak_plain", name: "Local CLI helper", poolId: null, allowedModels: null })];

    render(
      <MemoryRouter>
        <ApiKeys />
      </MemoryRouter>,
    );

    const row = (await screen.findByText("Local CLI helper")).closest("article") as HTMLElement;
    expect(row.querySelector("[data-key-scope]")).toBeNull();
  });

  it("updates pool, allowed models and Owner together with Save changes, and keeps edits on save error", async () => {
    state.pools = MULTI_POOLS;
    state.models = MODELS;
    state.keys = [
      record({
        id: "ak_1p",
        name: "1p-only backend",
        poolId: "pool-1p",
        allowedModels: ["anthropic/claude-sonnet-4-5"],
      }),
    ];

    render(
      <MemoryRouter>
        <ApiKeys />
      </MemoryRouter>,
    );

    const row = (await screen.findByText("1p-only backend")).closest("article") as HTMLElement;
    expect(within(row).getByText("1p")).toBeTruthy();
    expect(within(row).getByText("anthropic/claude-sonnet-4-5")).toBeTruthy();

    fireEvent.click(within(row).getByRole("button", { name: "Settings for 1p-only backend" }));
    const dialog = await screen.findByRole("dialog");

    // Change pool to G1 and add openai/gpt-5-mini
    fireEvent.click(within(dialog).getByRole("button", { name: /account pool for this key/i }));
    fireEvent.click(await screen.findByRole("option", { name: /G1/i }));
    fireEvent.click(within(dialog).getByRole("button", { name: /allowed models/i }));
    fireEvent.click(await screen.findByRole("option", { name: /gpt-5 mini/i }));

    // First try fails: error shows inline, dialog stays open and keeps edits
    state.updateError = "Could not save changes to the runtime.";
    fireEvent.click(within(dialog).getByRole("button", { name: /^save changes$/i }));
    expect(await within(dialog).findByText("Could not save changes to the runtime.")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: /account pool for this key: G1/i })).toBeTruthy();
    expect(within(dialog).getByText("openai/gpt-5-mini")).toBeTruthy();

    // Retry succeeds: updates row and closes dialog
    state.updateError = null;
    fireEvent.click(within(dialog).getByRole("button", { name: /^save changes$/i }));

    await waitFor(() => {
      expect(state.updateCalls).toContainEqual({
        id: "ak_1p",
        poolId: "pool-g1",
        allowedModels: ["anthropic/claude-sonnet-4-5", "openai/gpt-5-mini"],
      });
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(within(row).getByText("G1")).toBeTruthy();
    expect(within(row).getByText("openai/gpt-5-mini")).toBeTruthy();
  });

  it("shows blocked badge for a deleted pool and amber warning for a pool with Chat switched off", async () => {
    state.pools = MULTI_POOLS;
    state.keys = [
      record({
        id: "ak_deleted",
        name: "Client demo runner",
        poolId: "pool-retired",
        allowedModels: ["anthropic/claude-sonnet-4-5"],
      }),
      record({
        id: "ak_chatoff",
        name: "Nightly summariser",
        poolId: "pool-legacy",
        allowedModels: null,
      }),
    ];

    render(
      <MemoryRouter>
        <ApiKeys />
      </MemoryRouter>,
    );

    const deletedRow = (await screen.findByText("Client demo runner")).closest("article") as HTMLElement;
    expect(within(deletedRow).getByText("Blocked: pool deleted")).toBeTruthy();
    expect(within(deletedRow).getByText(/open settings to choose another pool or revoke/i)).toBeTruthy();

    const chatOffRow = (await screen.findByText("Nightly summariser")).closest("article") as HTMLElement;
    expect(within(chatOffRow).getByText("Chat off in pool")).toBeTruthy();
    expect(within(chatOffRow).getByText("Legacy batch")).toBeTruthy();

    // Opening settings for the deleted-pool key shows the deleted-pool warning notice
    fireEvent.click(within(deletedRow).getByRole("button", { name: "Settings for Client demo runner" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/the pool this key was bound to was deleted/i)).toBeTruthy();
  });

  it("shows no deleted warning while pools are loading, and disables the pool field in Settings and Create", async () => {
    let resolvePools: ((value: { ok: boolean; payload?: unknown }) => void) | null = null;
    state.poolsListHandler = () =>
      new Promise((resolve) => {
        resolvePools = resolve;
      });
    state.models = MODELS;
    state.keys = [
      record({
        id: "ak_1p",
        name: "1p-only backend",
        poolId: "pool-1p",
        allowedModels: ["anthropic/claude-sonnet-4-5"],
      }),
    ];

    render(
      <MemoryRouter>
        <ApiKeys />
      </MemoryRouter>,
    );

    const row = (await screen.findByText("1p-only backend")).closest("article") as HTMLElement;
    expect(within(row).queryByText("Blocked: pool deleted")).toBeNull();
    expect(within(row).queryByText("Pool not loaded")).toBeNull();
    expect(row.querySelector("[data-key-pool-deleted]")).toBeNull();
    expect(row.querySelector("[data-key-pool-unavailable]")).toBeNull();
    expect(within(row).getByText("anthropic/claude-sonnet-4-5")).toBeTruthy();
    expect(row.textContent).not.toContain("pool-1p");

    // Settings dialog: pool field disabled, shows "Loading account pools…", no notice, no raw id.
    fireEvent.click(within(row).getByRole("button", { name: "Settings for 1p-only backend" }));
    const settingsDialog = await screen.findByRole("dialog");
    const settingsField = within(settingsDialog).getByRole("button", {
      name: /account pool for this key: loading account pools/i,
    }) as HTMLButtonElement;
    expect(settingsField.disabled).toBe(true);
    expect(settingsField.textContent).toContain("Loading account pools…");
    expect(settingsDialog.textContent).not.toContain("pool-1p");
    expect(settingsDialog.querySelector("[data-api-key-pool-deleted-notice]")).toBeNull();
    expect(settingsDialog.querySelector("[data-api-key-pool-unavailable-notice]")).toBeNull();
    fireEvent.click(within(settingsDialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Create dialog: pool field disabled, shows "Loading account pools…", no notice.
    fireEvent.click(screen.getByRole("button", { name: /new api key/i }));
    const createDialog = await screen.findByRole("dialog");
    const createField = within(createDialog).getByRole("button", {
      name: /account pool for this key: loading account pools/i,
    }) as HTMLButtonElement;
    expect(createField.disabled).toBe(true);
    expect(createField.textContent).toContain("Loading account pools…");
    expect(createDialog.querySelector("[data-api-key-pool-unavailable-notice]")).toBeNull();

    // Resolve the pending pools request to clean up cleanly.
    resolvePools?.({ ok: true, payload: { pools: MULTI_POOLS, defaultPoolId: "default", agentPools: {} } });
  });

  it("shows Pool not loaded, not a deleted pool, while the runtime can't open its pool store", async () => {
    state.poolsListHandler = async () => ({
      ok: true,
      payload: {
        pools: [
          { id: "default", name: "Default Pool", isDefault: true, accountOrder: [], accountCount: 0, readyCount: 0 },
        ],
        defaultPoolId: "default",
        agentPools: {},
        storeUnavailable: true,
      },
    });
    state.keys = [record({ id: "ak_1p", name: "1p-only backend", poolId: "pool-1p", allowedModels: null })];

    render(
      <MemoryRouter>
        <ApiKeys />
      </MemoryRouter>,
    );

    const row = (await screen.findByText("1p-only backend")).closest("article") as HTMLElement;
    expect(await within(row).findByText("Pool not loaded")).toBeTruthy();
    expect(within(row).queryByText("Blocked: pool deleted")).toBeNull();
  });

  it("shows Pool not loaded when the pools list fails, keeps expired/unbound rows intact, disables pool fields, and saves model changes without poolId", async () => {
    const FAILED_SENTENCE =
      "The account pools couldn't be loaded, so this key's pool can't be shown. Reload the page to try again.";
    state.poolsListHandler = async () => ({ ok: false, error: { message: "pool store unavailable" } });
    state.models = MODELS;
    state.keys = [
      record({
        id: "ak_1p",
        name: "1p-only backend",
        poolId: "pool-1p",
        allowedModels: ["anthropic/claude-sonnet-4-5"],
      }),
      record({
        id: "ak_expired",
        name: "Expired bound key",
        poolId: "pool-1p",
        expiresAt: Date.now() - 60_000,
      }),
      record({
        id: "ak_unbound",
        name: "Unbound helper",
        poolId: null,
        allowedModels: null,
      }),
    ];

    render(
      <MemoryRouter>
        <ApiKeys />
      </MemoryRouter>,
    );

    const row = (await screen.findByText("1p-only backend")).closest("article") as HTMLElement;
    await waitFor(() => expect(within(row).getByText("Pool not loaded")).toBeTruthy());
    expect(within(row).getByText(FAILED_SENTENCE)).toBeTruthy();
    expect(within(row).queryByText("Blocked: pool deleted")).toBeNull();
    expect(within(row).getByText("anthropic/claude-sonnet-4-5")).toBeTruthy();

    // Expired key keeps its own tag; unbound key shows none of the pool failure copy.
    const expiredRow = screen.getByText("Expired bound key").closest("article") as HTMLElement;
    expect(within(expiredRow).getByText("Expired")).toBeTruthy();
    expect(within(expiredRow).queryByText("Pool not loaded")).toBeNull();
    const unboundRow = screen.getByText("Unbound helper").closest("article") as HTMLElement;
    expect(within(unboundRow).queryByText("Pool not loaded")).toBeNull();
    expect(unboundRow.textContent).not.toContain(FAILED_SENTENCE);

    // Create dialog disables the pool field and shows "Pool not loaded".
    fireEvent.click(screen.getByRole("button", { name: /new api key/i }));
    const createDialog = await screen.findByRole("dialog");
    const createField = within(createDialog).getByRole("button", {
      name: /account pool for this key: pool not loaded/i,
    }) as HTMLButtonElement;
    expect(createField.disabled).toBe(true);
    expect(within(createDialog).getByText(FAILED_SENTENCE)).toBeTruthy();
    fireEvent.click(within(createDialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Settings dialog disables the pool field, shows the cleared notice, and saving allowed models omits poolId.
    fireEvent.click(within(row).getByRole("button", { name: "Settings for 1p-only backend" }));
    const settingsDialog = await screen.findByRole("dialog");
    const settingsField = within(settingsDialog).getByRole("button", {
      name: /account pool for this key: pool not loaded/i,
    }) as HTMLButtonElement;
    expect(settingsField.disabled).toBe(true);
    expect(settingsDialog.textContent).not.toContain("pool-1p");
    expect(within(settingsDialog).getByText(FAILED_SENTENCE)).toBeTruthy();
    expect(settingsDialog.querySelector("[data-api-key-pool-deleted-notice]")).toBeNull();

    fireEvent.click(within(settingsDialog).getByRole("button", { name: /allowed models/i }));
    fireEvent.click(await screen.findByRole("option", { name: /gpt-5 mini/i }));
    fireEvent.click(within(settingsDialog).getByRole("button", { name: /^save changes$/i }));

    await waitFor(() => expect(state.updateCalls).toHaveLength(1));
    expect(state.updateCalls[0]).toEqual({
      id: "ak_1p",
      allowedModels: ["anthropic/claude-sonnet-4-5", "openai/gpt-5-mini"],
    });
    expect("poolId" in state.updateCalls[0]).toBe(false);
  });

  it("keeps showing the pool name after a failed refresh following a good load", async () => {
    let failRefresh = false;
    state.poolsListHandler = async () =>
      failRefresh
        ? { ok: false, error: { message: "transient refresh failure" } }
        : { ok: true, payload: { pools: MULTI_POOLS, defaultPoolId: "default", agentPools: {} } };
    state.keys = [
      record({
        id: "ak_1p",
        name: "1p-only backend",
        poolId: "pool-1p",
        allowedModels: null,
      }),
    ];

    render(
      <MemoryRouter>
        <ApiKeys />
      </MemoryRouter>,
    );

    const row = (await screen.findByText("1p-only backend")).closest("article") as HTMLElement;
    await waitFor(() => expect(within(row).getByText("1p")).toBeTruthy());

    // Trigger a refresh that fails: earlier pool list stays in hand, so "1p" stays shown.
    failRefresh = true;
    for (const cb of state.listeners.get("config.changed") ?? []) cb();
    await waitFor(() => expect(within(row).getByText("1p")).toBeTruthy());
    expect(within(row).queryByText("Pool not loaded")).toBeNull();
    expect(within(row).queryByText("Blocked: pool deleted")).toBeNull();
  });
});
