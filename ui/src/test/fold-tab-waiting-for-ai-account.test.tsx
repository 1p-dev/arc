/** @vitest-environment jsdom */

/**
 * When Fold pauses indexing (`status = "paused"`, `blocked_reason = "provider_unavailable"`)
 * and no chat model is connected, `memory_systems.fold_status` marks
 * `waiting_for_ai_account: true`. The Memory Space Fold tab and header pill
 * then show "Waiting for an AI account", link to Accounts, and disable the
 * pause / re-index controls with that reason. When a chat model IS connected
 * (e.g. an embedding outage), `waiting_for_ai_account` is absent and today's
 * wording and enabled controls remain unchanged.
 */

import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  api: {
    getStatus: vi.fn(),
    getMemoryStatus: vi.fn(),
    getMemoryUsage: vi.fn(),
    repairMemoryBinding: vi.fn(),
  },
}));

vi.mock("@/gateway/foldApi", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useFoldApi: () => state.api,
}));
vi.mock("@/gateway/hooks", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/gateway/useVisiblePolling", () => ({
  useVisiblePolling: () => {},
}));
vi.mock("@/components/fold/FoldUnindexedStrip", () => ({ FoldUnindexedStrip: () => null }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import {
  FOLD_WAITING_FOR_AI_ACCOUNT_REASON,
  foldTabWaitingForAiAccount,
} from "@/components/fold/FoldRuntimeUi";
import { createFoldApi, type MemorySystemFoldStatus } from "@/gateway/foldApi";
import { FoldBindingPill, MemoryFoldTab } from "@/pages/Memories";

const DETAIL = {
  slug: "team-notes",
  title: "Team notes",
  fold_project: "team-notes",
  fold_project_id: "p1",
} as never;

function liveWaitingStatus(waitingForAiAccount: boolean): MemorySystemFoldStatus {
  return {
    slug: "team-notes",
    configured: true,
    health: "live",
    fold_project: "team-notes",
    fold_project_id: "p1",
    runtime_id: "rt-1",
    runtime_health: {
      runtime_id: "rt-1",
      project_id: "p1",
      status: "waiting",
      last_job: {
        id: "job-1",
        status: "paused",
        phase: "waiting",
        waiting: true,
        blockedReason: "provider_unavailable",
      },
    },
    shared_with_workspace: false,
    project_slug: "team-notes",
    root_path: "/workspaces/main/memory",
    memory_count: 0,
    expected_root: "/workspaces/main/memory",
    source_files: 6,
    last_indexed: null,
    ...(waitingForAiAccount ? { waiting_for_ai_account: true } : {}),
  };
}

beforeEach(() => {
  state.api.getStatus.mockReset();
  state.api.getMemoryStatus.mockReset();
  state.api.getMemoryUsage.mockReset().mockResolvedValue(null);
  state.api.repairMemoryBinding.mockReset();
});

describe("MemoryFoldTab: waiting for an AI account", () => {
  it("shows Waiting for an AI account once, links to Accounts, and disables indexing controls with the reason", async () => {
    state.api.getMemoryStatus.mockResolvedValue(liveWaitingStatus(true));

    render(
      <MemoryRouter>
        <MemoryFoldTab detail={DETAIL} />
      </MemoryRouter>,
    );

    await screen.findByText("Status and controls");

    expect(screen.getAllByText("Waiting for an AI account")).toHaveLength(1);
    expect(
      screen.getByText("Indexing starts by itself within a minute of connecting one."),
    ).toBeInTheDocument();

    const connectLink = screen.getByRole("link", { name: "Connect an account" });
    expect(connectLink).toHaveAttribute("href", "/admin/accounts");
    expect(screen.getByRole("link", { name: "View on Fold overview" })).toBeInTheDocument();

    for (const name of [/Pause indexing/i, /Index changes/i, /Full re-index/i]) {
      const btn = screen.getByRole("button", { name });
      expect(btn).toBeDisabled();
      expect(btn).toHaveAttribute("title", FOLD_WAITING_FOR_AI_ACCOUNT_REASON);
      expect(btn.parentElement).toHaveAttribute("title", FOLD_WAITING_FOR_AI_ACCOUNT_REASON);
    }
  });

  it("keeps today's Waiting copy and live controls when an AI account is connected (embedding outage)", async () => {
    state.api.getMemoryStatus.mockResolvedValue(liveWaitingStatus(false));

    render(
      <MemoryRouter>
        <MemoryFoldTab detail={DETAIL} />
      </MemoryRouter>,
    );

    await screen.findByText("Status and controls");

    expect(screen.getByText("Waiting")).toBeInTheDocument();
    expect(screen.getByText("Indexing work is waiting to continue.")).toBeInTheDocument();
    expect(screen.queryByText("Waiting for an AI account")).toBeNull();
    expect(screen.queryByRole("link", { name: "Connect an account" })).toBeNull();

    for (const name of [/Pause indexing/i, /Index changes/i, /Full re-index/i]) {
      expect(screen.getByRole("button", { name })).toBeEnabled();
    }
  });

  it("does not override an operator-paused index", () => {
    const status = liveWaitingStatus(true);
    status.runtime_health = {
      ...status.runtime_health!,
      status: "indexing_paused",
      pause: { paused: true, phase: "paused" },
    };
    expect(foldTabWaitingForAiAccount(status)).toBe(false);
  });
});

describe("FoldBindingPill: parity with Fold tab waiting state", () => {
  it("shows Waiting for an AI account when waiting_for_ai_account is true", async () => {
    state.api.getMemoryStatus.mockResolvedValue(liveWaitingStatus(true));

    render(
      <MemoryRouter>
        <FoldBindingPill detail={DETAIL} />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText(/Waiting for an AI account/)).toBeInTheDocument());
  });

  it("keeps Waiting when waiting_for_ai_account is absent", async () => {
    state.api.getMemoryStatus.mockResolvedValue(liveWaitingStatus(false));

    render(
      <MemoryRouter>
        <FoldBindingPill detail={DETAIL} />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText(/· Waiting$/)).toBeInTheDocument());
    expect(screen.queryByText(/Waiting for an AI account/)).toBeNull();
  });
});

describe("createFoldApi.getMemoryStatus", () => {
  it("preserves waiting_for_ai_account and last_job from memory_systems.fold_status", async () => {
    const gateway = {
      request: vi.fn().mockResolvedValue({
        ok: true,
        payload: {
          status: {
            slug: "team-notes",
            configured: true,
            health: "live",
            fold_project: "team-notes",
            fold_project_id: "p1",
            shared_with_workspace: false,
            project_slug: "team-notes",
            root_path: "/workspaces/main/memory",
            memory_count: 0,
            expected_root: "/workspaces/main/memory",
            source_files: 6,
            last_indexed: null,
          },
          runtime_id: "rt-1",
          waiting_for_ai_account: true,
          runtime_health: {
            runtime_id: "rt-1",
            ok: true,
            health: { status: "waiting" },
            last_job: {
              id: "job-1",
              status: "paused",
              phase: "waiting",
              waiting: true,
              blockedReason: "provider_unavailable",
            },
          },
        },
      }),
    };

    const result = await createFoldApi(gateway as never).getMemoryStatus("team-notes");
    expect(result.waiting_for_ai_account).toBe(true);
    expect(result.runtime_health?.last_job).toEqual({
      id: "job-1",
      status: "paused",
      phase: "waiting",
      waiting: true,
      blockedReason: "provider_unavailable",
    });
  });
});
