/** @vitest-environment jsdom */

import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The API keys page shows what each key has spent (#427). Rendered rather than
 * asserted against source, because the failure this guards against is a silent
 * one: the row still renders, the spend cell just reads as nothing.
 *
 * Payload shapes here mirror what mai actually returned during verification.
 */

const state = vi.hoisted(() => ({
  keys: [] as Array<Record<string, unknown>>,
  usage: null as Record<string, unknown> | null,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({
    request: vi.fn(async (method: string) => {
      if (method === "apikeys.list") return { ok: true, payload: { keys: state.keys } };
      return { ok: true, payload: {} };
    }),
    on: () => () => undefined,
  }),
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/gateway/jobsApi", () => ({
  useApiKeyUsage: () => ({
    data: state.usage,
    loading: false,
    error: null,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: () => undefined,
}));

vi.mock("@/site-assist/AssistPrompt", () => ({
  AssistExplainButton: () => null,
}));

import ApiKeys from "@/pages/ApiKeys";

function key(overrides: Record<string, unknown> = {}) {
  return {
    id: "ak_1",
    name: "Partner app",
    keyPrefix: "ek_abc123",
    scopes: ["completions"],
    createdAt: Date.now() - 86_400_000,
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: Date.now() - 60_000,
    useCount: 9,
    ...overrides,
  };
}

function usage(totals: Record<string, number>, id = "ak_1") {
  return {
    startMs: 0,
    endMs: 0,
    keys: [
      {
        id,
        name: "Partner app",
        keyPrefix: "ek_abc123",
        revokedAt: null,
        useCount: 9,
        totals: {
          calls: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          ...totals,
        },
        byModel: [],
        byDay: [],
      },
    ],
  };
}

async function renderPage() {
  const view = render(
    <MemoryRouter>
      <ApiKeys />
    </MemoryRouter>,
  );
  // The key list resolves on mount.
  expect(await screen.findByText("Partner app")).toBeTruthy();
  return view;
}

function keyRow() {
  return screen.getByText("Partner app").closest("[data-key-id]") as HTMLElement;
}

beforeEach(() => {
  state.keys = [key()];
  state.usage = usage({ calls: 3, totalTokens: 2686, costUsd: 0.0349 });
});

describe("Admin > API keys spend column", () => {
  it("shows what the key spent beside what it requested", async () => {
    await renderPage();
    const row = within(keyRow());

    // Cents at two decimals, matching the Usage page's shared formatter.
    expect(row.getByText("$0.03")).toBeTruthy();
    expect(row.getByText(/3K tokens · 3 calls/)).toBeTruthy();
    // Requests is the separate, larger figure, now inline on the row's second
    // line rather than in a column of its own.
    expect(row.getByText(/9 requests/)).toBeTruthy();
  });

  it("keeps a sub-cent spend visible instead of rounding it to nothing", async () => {
    // A single cheap call really does cost a fraction of a penny; "$0.00"
    // beside a non-zero call count reads as broken.
    state.usage = usage({ calls: 1, totalTokens: 21, costUsd: 0.0000349 });
    await renderPage();

    expect(within(keyRow()).getByText("<$0.0001")).toBeTruthy();
  });

  it("labels the bare counter requests, not uses", async () => {
    await renderPage();

    expect(within(keyRow()).getByText(/9 requests/)).toBeTruthy();
    expect(screen.queryByText(/uses/i)).toBeNull();
  });

  it("explains why requests and spend disagree, where the numbers are", async () => {
    await renderPage();

    const hint = within(keyRow()).getByText(/9 requests/).getAttribute("title") ?? "";
    expect(hint).toMatch(/model listings/i);
    expect(hint).toMatch(/failed/i);
  });

  it("shows a dash, not a false zero, for a key that has spent nothing", async () => {
    state.usage = usage({ calls: 0 });
    await renderPage();

    expect(within(keyRow()).getByText("—")).toBeTruthy();
    expect(within(keyRow()).queryByText("$0.00")).toBeNull();
  });

  it("keeps the key listed when the spend call returns nothing at all", async () => {
    // An older runtime resolves usage to null; the credential must still show.
    state.usage = null;
    await renderPage();

    expect(within(keyRow()).getByText("—")).toBeTruthy();
    expect(within(keyRow()).getByText("ek_abc123…")).toBeTruthy();
  });

  it("separates a key that cannot spend from one that simply has not", async () => {
    // The live history-reader key has hundreds of thousands of requests and no
    // model access; a bare dash beside that number reads as a broken figure.
    state.keys = [
      key({ id: "ak_reader", name: "History reader", scopes: ["history.read"], useCount: 626_717 }),
      key({ id: "ak_idle", name: "Idle app", scopes: ["completions"], useCount: 2 }),
    ];
    state.usage = { startMs: 0, endMs: 0, keys: [] };
    render(
      <MemoryRouter>
        <ApiKeys />
      </MemoryRouter>,
    );
    expect(await screen.findByText("History reader")).toBeTruthy();

    const reader = within(screen.getByText("History reader").closest("[data-key-id]") as HTMLElement);
    expect(reader.getByText("No model access")).toBeTruthy();
    expect(reader.queryByText("—")).toBeNull();

    const idle = within(screen.getByText("Idle app").closest("[data-key-id]") as HTMLElement);
    expect(idle.getByText("—")).toBeTruthy();
    expect(idle.queryByText("No model access")).toBeNull();
  });

  it("does not attribute one key's spend to another", async () => {
    state.keys = [key(), key({ id: "ak_2", name: "Other app", useCount: 0 })];
    state.usage = usage({ calls: 3, totalTokens: 2686, costUsd: 0.0349 }, "ak_1");
    await renderPage();

    const other = within(screen.getByText("Other app").closest("[data-key-id]") as HTMLElement);
    expect(other.getByText("—")).toBeTruthy();
    expect(other.queryByText("$0.0349")).toBeNull();
  });
});
