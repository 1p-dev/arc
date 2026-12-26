/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readPoolAssignChange } from "@/components/permissions/pool-assign-change";

const mocks = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ request: mocks.request }) }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));

import { PermissionRequestNoticeCard } from "@/components/permissions/PermissionRequestCard";

const pool = {
  kind: "pool-assign",
  poolId: "studio",
  poolName: "Studio Pool",
  payerSummary: "Studio Pool (studio)",
  targetId: "studio",
  coversChildren: true,
};
const SIX = ["a", "b", "c", "d", "e", "f"].map((id) => `anthropic:${id}`);

const create = {
  ...pool,
  targetKind: "pool-create",
  accountOrder: SIX,
  disabledKinds: { chat: true },
  strategy: { kind: "auto", models: ["m-1", "m-2"] },
  placement: "fill",
  harnessSignInRefs: ["google-antigravity:node-1"],
  addedHarnessSignIns: [
    { profileId: "google-antigravity:node-1", harnessName: "Antigravity CLI", computerName: "workstation-1" },
  ],
  allowedHarnesses: ["arc", "claude"],
};
const update = {
  ...pool,
  targetKind: "pool-update",
  expectedRevision: "rev-1",
  nextPoolName: "Studio 2",
  previousAccountOrder: ["anthropic:f", "anthropic:old"],
  accountOrder: SIX,
  previousDisabledKinds: { chat: true, "web-search": true },
  disabledKinds: { "web-search": true, transcription: true },
  placement: null,
  affectedProjects: ["Studio"],
  affectedAgents: ["coder"],
  boundApiKeyCount: 2,
};
const remove = {
  ...pool,
  targetKind: "pool-delete",
  accountOrder: SIX,
  previousHarnessSignInRefs: ["google-antigravity:node-1", "google-antigravity:node-2"],
  removedHarnessSignInLabels: { "google-antigravity:node-1": "Antigravity CLI on workstation-1, default home" },
};
const unassign = {
  ...pool,
  targetKind: "agent-unassign",
  targetId: "coder",
  agentName: "Coder",
  previousPoolId: "studio",
  nextPools: [
    { poolId: "g1", poolName: "G1", payerSummary: "G1 (g1)", projects: ["Gen"] },
    { poolName: "Claude Code's own accounts", payerSummary: "the accounts Claude Code uses", projects: ["Plain"] },
  ],
};

function renderCard(change: Record<string, unknown>) {
  return render(
    <MemoryRouter>
      <PermissionRequestNoticeCard
        system={{
          data: {
            requestId: "req-life-1",
            event: "requested",
            expiresAtMs: Date.now() + 60_000,
            requesterId: "main",
            requesterName: "Nova",
            question: "Nova asks to change a pool",
            asked: "change a pool",
            targetId: String(change.targetId),
            change,
          },
        }}
      />
    </MemoryRouter>,
  );
}

const fact = (container: HTMLElement, id: string) =>
  container.querySelector(`[data-pool-fact="${id}"]`)?.textContent ?? null;

beforeEach(() => mocks.request.mockReset());
afterEach(cleanup);

describe("pool lifecycle cards", () => {
  it.each([
    ["pool-create", create],
    ["pool-update", update],
    ["pool-delete", remove],
    ["agent-unassign", unassign],
  ])("lets the operator approve a %s card", async (_kind, change) => {
    mocks.request.mockImplementation(async () => ({ ok: true, payload: { request: {} } }));
    renderCard(change);
    expect(screen.queryByText("Arc can't read this request.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Approve$/i }));
    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith("permission.request.resolve", {
        id: "req-life-1",
        decision: "approve",
      }),
    );
  });

  it("shows everything a create writes", () => {
    const { container } = renderCard(create);
    for (const id of SIX) expect(fact(container, "accounts")).toContain(id);
    expect(fact(container, "kinds-off")).toBe("Chat");
    expect(fact(container, "strategy")).toBe("Auto (m-1, m-2)");
    expect(fact(container, "placement")).toBe("Fill (use order first)");
    expect(fact(container, "sign-ins")).toBe("Antigravity CLI on workstation-1, default home");
    expect(fact(container, "allowed-harnesses")).toBe("Arc, Claude Code");
  });

  it("says when a create allows no harness sign-ins", () => {
    const { container } = renderCard({ ...create, harnessSignInRefs: [], addedHarnessSignIns: undefined });
    expect(fact(container, "sign-ins")).toBe("None");
  });

  it("names an update's accounts, and tells two of one name apart by their ids", () => {
    const { container } = renderCard({
      ...update,
      previousAccountOrder: ["anthropic:f", "anthropic:old"],
      accountOrder: ["anthropic:f", "anthropic:a", "anthropic:b"],
      accountNames: {
        "anthropic:f": "Work",
        "anthropic:old": "Home",
        "anthropic:a": "API key",
        "anthropic:b": "API key",
      },
    });
    expect(fact(container, "accounts-removed")).toBe("Home");
    expect(fact(container, "accounts")).toBe("WorkAPI key (anthropic:a)API key (anthropic:b)");
  });

  it("shows what an update adds, removes, reorders, and turns on and off", () => {
    const { container } = renderCard(update);
    expect(fact(container, "new-name")).toBe("Studio 2");
    expect(fact(container, "accounts-added")).toBe("anthropic:aanthropic:banthropic:canthropic:danthropic:e");
    expect(fact(container, "accounts-removed")).toBe("anthropic:old");
    expect(fact(container, "accounts")).toBe(SIX.join(""));
    expect(fact(container, "kinds-on")).toBe("Chat");
    expect(fact(container, "kinds-off")).toBe("Transcription");
    expect(fact(container, "placement")).toBe("Inherit install setting");
    expect(fact(container, "affected-projects")).toBe("Studio");
    expect(fact(container, "affected-agents")).toBe("coder");
    expect(fact(container, "affected-keys")).toBe("2 use this pool");
  });

  it("says which other pools an added account is already in", () => {
    const accountOtherPools = { "anthropic:b": ["G1 (g1)"] };
    const created = renderCard({ ...create, accountOtherPools });
    expect(fact(created.container, "accounts")).toContain("anthropic:b. Also in: G1 (g1)");
    created.unmount();
    const updated = renderCard({ ...update, accountOtherPools });
    expect(fact(updated.container, "accounts-added")).toContain("anthropic:b. Also in: G1 (g1)");
  });

  it("names every account and harness sign-in in a pool to delete", () => {
    const { container } = renderCard(remove);
    expect(fact(container, "accounts")).toBe(SIX.join(""));
    expect(fact(container, "sign-ins")).toBe(
      "Antigravity CLI on workstation-1, default homegoogle-antigravity:node-2Computers stay signed in.",
    );
  });

  it("names every next pool, who pays and for which projects on an unassign", () => {
    const { container } = renderCard(unassign);
    expect(fact(container, "agent")).toBe("Coder");
    expect(fact(container, "next-pools")).toBe("G1 (g1) in Genthe accounts Claude Code uses in Plain");
    expect(fact(container, "elsewhere")).toBe("Chats in any other project pay by that project's settings.");
  });

  it("says which chats each next pool pays for where a harness agent's two kinds differ", () => {
    const { container } = renderCard({
      ...unassign,
      nextPools: [
        { poolId: "g1", poolName: "G1", payerSummary: "G1 (g1)", projects: ["Plain"], chats: "harness" },
        { poolId: "default", poolName: "Default Pool", payerSummary: "Default Pool", projects: ["Plain"], chats: "arc" },
        { poolId: "default", poolName: "Default Pool", payerSummary: "Default Pool", projects: ["House"] },
      ],
    });
    expect(fact(container, "next-pools")).toBe(
      "G1 (g1) in Plain for chats on a coding harnessDefault Pool in Plain for chats and tasks on ArcDefault Pool in House",
    );
  });

  it.each([
    ["an update without the capabilities it replaces", { ...update, previousDisabledKinds: undefined }],
    ["an update without the accounts it replaces", { ...update, previousAccountOrder: undefined }],
    ["an update that changes nothing", { ...pool, targetKind: "pool-update", expectedRevision: "rev-1" }],
    ["other pools that aren't a list", { ...create, accountOtherPools: { "anthropic:b": "G1" } }],
    ["an unknown capability", { ...create, disabledKinds: { teleport: true } }],
    ["a delete that doesn't say which sign-ins go", { ...remove, previousHarnessSignInRefs: undefined }],
    ["a delete aimed at another pool", { ...remove, targetId: "g1" }],
    ["an unassign that names no next pool", { ...unassign, nextPools: [] }],
    [
      "an unassign for chats this page doesn't know",
      { ...unassign, nextPools: [{ poolName: "G1", payerSummary: "G1 (g1)", projects: ["Gen"], chats: "phone" }] },
    ],
  ])("can't be approved: %s", (_label, change) => {
    expect(readPoolAssignChange(change)).toBeUndefined();
    renderCard(change);
    expect(screen.getByText("Arc can't read this request.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Approve/i })).toBeNull();
  });
});
