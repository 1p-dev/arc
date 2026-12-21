/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatPoolAssignAllowedHarnesses,
  poolAssignAppliesTo,
  readPoolAssignChange,
} from "@/components/permissions/pool-assign-change";
import type { GatewayClient } from "@/gateway/client";
import {
  PermissionRequestStaleError,
  resolvePermissionRequest,
  type PermissionRequestStaleWhat,
} from "@/gateway/permissionRequests";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request }),
}));
vi.mock("@/components/ProviderLogo", () => ({
  ProviderLogo: () => null,
}));

import { PermissionRequestNoticeCard } from "@/components/permissions/PermissionRequestCard";

const WINDOW_MS = 60_000;

function card(data: Record<string, unknown>) {
  return (
    <MemoryRouter>
      <PermissionRequestNoticeCard
        system={{
          data: {
            requestId: "req-pool-2",
            event: "requested",
            expiresAtMs: Date.now() + WINDOW_MS,
            requesterId: "main",
            requesterName: "Nova",
            question: "Nova asks to update G1",
            asked: "update G1",
            targetId: "g1",
            ...data,
          },
        }}
      />
    </MemoryRouter>
  );
}

beforeEach(() => {
  mocks.request.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("readPoolAssignChange for harness-sign-ins and allowed-harnesses", () => {
  it("parses both new targetKinds and rejects empty allowedHarnesses lists", () => {
    const signIns = readPoolAssignChange({
      kind: "pool-assign",
      poolId: "g1",
      poolName: "G1",
      payerSummary: "G1 accounts",
      targetKind: "harness-sign-ins",
      targetId: "g1",
      coversChildren: false,
      harnessSignInRefs: ["google-antigravity:node-1~agy-d2"],
      previousHarnessSignInRefs: null,
      addedHarnessSignIns: [
        {
          profileId: "google-antigravity:node-1~agy-d2",
          displayName: "Workstation D2",
          harnessName: "Antigravity CLI",
          computerName: "workstation-1",
          home: "agy-d2",
          account: "dev@example.com",
          otherPools: ["Default Pool (instance accounts)"],
          usedByProjects: ["Alpha", "Beta"],
          otherProjectsWarning: ["Beta"],
        },
      ],
      poolServesNoProject: true,
    });
    expect(signIns?.targetKind).toBe("harness-sign-ins");
    expect(signIns?.addedHarnessSignIns?.[0]?.otherProjectsWarning).toEqual(["Beta"]);
    expect(signIns?.poolServesNoProject).toBe(true);

    const allowed = readPoolAssignChange({
      kind: "pool-assign",
      poolId: "g1",
      poolName: "G1",
      payerSummary: "G1 accounts",
      targetKind: "allowed-harnesses",
      targetId: "g1",
      coversChildren: false,
      allowedHarnesses: ["claude", "codex"],
      previousAllowedHarnesses: null,
    });
    expect(allowed?.targetKind).toBe("allowed-harnesses");
    expect(allowed?.allowedHarnesses).toEqual(["claude", "codex"]);
    expect(allowed?.previousAllowedHarnesses).toBeNull();

    // Empty allowedHarnesses array must be rejected (fail closed).
    expect(
      readPoolAssignChange({
        kind: "pool-assign",
        poolId: "g1",
        poolName: "G1",
        payerSummary: "G1 accounts",
        targetKind: "allowed-harnesses",
        targetId: "g1",
        coversChildren: false,
        allowedHarnesses: [],
      }),
    ).toBeUndefined();

    // Formatting [] or undefined must never claim "All compatible".
    expect(formatPoolAssignAllowedHarnesses([])).toBe("None allowed (invalid stored value)");
    expect(formatPoolAssignAllowedHarnesses(undefined, true)).toBe("None allowed (invalid stored value)");
    expect(formatPoolAssignAllowedHarnesses(undefined)).toBe("Not reported");
    expect(formatPoolAssignAllowedHarnesses(null)).toBe("All compatible");
  });

  it("fails closed (returns undefined and omits PoolAssignTerms) on malformed payloads for both new kinds", () => {
    const baseAllowed = {
      kind: "pool-assign",
      poolId: "g1",
      poolName: "G1",
      payerSummary: "G1 accounts",
      targetKind: "allowed-harnesses",
      targetId: "g1",
      coversChildren: false,
      allowedHarnesses: ["claude"],
    };
    const baseSignIns = {
      kind: "pool-assign",
      poolId: "g1",
      poolName: "G1",
      payerSummary: "G1 accounts",
      targetKind: "harness-sign-ins",
      targetId: "g1",
      coversChildren: false,
      harnessSignInRefs: ["google-antigravity:node-1~agy-d2"],
    };

    const malformedPayloads: Array<Record<string, unknown>> = [
      { ...baseAllowed, previousAllowedHarnesses: [] },
      { ...baseAllowed, previousAllowedHarnesses: "bad" },
      { ...baseAllowed, allowedHarnesses: ["claude", 123] },
      { ...baseAllowed, targetId: "other-pool" },
      { ...baseAllowed, previousAllowedHarnessesInvalid: "yes" },
      { ...baseSignIns, harnessSignInRefs: [123] },
      { ...baseSignIns, previousHarnessSignInRefs: "bad" },
      { ...baseSignIns, previousHarnessSignInRefs: [123] },
      { ...baseSignIns, targetId: "other-pool" },
      { ...baseSignIns, poolServesNoProject: "yes" },
      {
        ...baseSignIns,
        addedHarnessSignIns: [
          {
            profileId: "google-antigravity:node-1~agy-d2",
            harnessName: "Antigravity CLI",
            computerName: "workstation-1",
            otherProjectsWarning: "Beta",
          },
        ],
      },
      { ...baseSignIns, removedHarnessSignInLabels: { "google-antigravity:node-1": 42 } },
    ];

    for (const payload of malformedPayloads) {
      expect(readPoolAssignChange(payload)).toBeUndefined();
      const { container, unmount } = render(card({ change: payload }));
      expect(container.querySelector("[data-pool-assign-terms]")).toBeNull();
      expect(container.querySelector("[data-permission-request-permissions-link]")).toBeNull();
      expect(screen.getByText("Arc can't read this request.")).toBeTruthy();
      expect(screen.getByText(/Nova/)).toBeTruthy();
      expect(screen.queryByRole("button", { name: /Approve/i })).toBeNull();
      expect(screen.getByRole("button", { name: /^No$/i })).toBeTruthy();
      unmount();
    }
  });

  it("lets the operator dismiss a malformed pool-assign card with No without offering Approve or a Permissions link", async () => {
    mocks.request.mockImplementation(async () => ({ ok: true, payload: { request: {} } }));
    const { container } = render(
      card({
        requesterId: "helper",
        requesterName: "Helper",
        question: "Helper asks to update G1",
        change: { kind: "pool-assign", poolId: "g1" },
      }),
    );

    expect(screen.getByText("Arc can't read this request.")).toBeTruthy();
    expect(screen.getByText(/Helper/)).toBeTruthy();
    expect(screen.queryByText("Helper asks to update G1")).toBeNull();
    expect(screen.queryByRole("button", { name: /Approve/i })).toBeNull();
    expect(container.querySelector("[data-permission-request-permissions-link]")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /^No$/i }));
    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith("permission.request.resolve", {
        id: "req-pool-2",
        decision: "deny",
      }),
    );
  });
});

describe("PermissionRequestNoticeCard PoolAssignTerms (harness-sign-ins and allowed-harnesses)", () => {
  it("renders full harness-sign-ins terms, standout cross-project warning, poolServesNoProject, removed labels, and never says owner or belongs to", () => {
    const { container } = render(
      card({
        question: "Nova asks to update harness sign-in references for account pool G1",
        change: {
          kind: "pool-assign",
          poolId: "g1",
          poolName: "G1",
          payerSummary: "G1 accounts",
          targetKind: "harness-sign-ins",
          targetId: "g1",
          coversChildren: false,
          harnessSignInRefs: ["google-antigravity:node-1~agy-d2"],
          previousHarnessSignInRefs: ["google-antigravity:node-old"],
          addedHarnessSignIns: [
            {
              profileId: "google-antigravity:node-1~agy-d2",
              displayName: "Workstation D2",
              harnessName: "Antigravity CLI",
              computerName: "workstation-1",
              home: "agy-d2",
              account: "dev@example.com",
              otherPools: ["Default Pool (instance accounts)"],
              usedByProjects: ["Alpha", "Beta"],
              otherProjectsWarning: ["Beta"],
            },
          ],
          removedHarnessSignInLabels: {
            "google-antigravity:node-old": "Old Laptop (Antigravity CLI on laptop-1, default home)",
          },
          poolServesNoProject: true,
        },
      }),
    );

    const terms = container.querySelector('[data-pool-assign-terms="harness-sign-ins"]');
    expect(terms).not.toBeNull();
    const text = terms!.textContent ?? "";

    // Added sign-in facts
    expect(text).toContain("Workstation D2");
    expect(text).toContain("Antigravity CLI");
    expect(text).toContain("workstation-1");
    expect(text).toContain("~/agy-d2");
    expect(text).toContain("account dev@example.com");
    expect(text).toContain("Also in: Default Pool (instance accounts)");
    expect(text).toContain("Used by agents in: Alpha, Beta");

    // Standout cross-project warning outside the muted dl
    const warning = container.querySelector(
      '[data-pool-assign-other-projects-warning="google-antigravity:node-1~agy-d2"]',
    );
    expect(warning).not.toBeNull();
    expect(warning?.textContent).toContain("Used by agents in another project");
    expect(warning?.textContent).toContain("Beta");
    expect(warning?.closest("dl")).toBeNull();

    // Unattached pool note & removed label
    expect(container.querySelector("[data-pool-assign-serves-no-project]")?.textContent).toBe(
      "This pool serves no project.",
    );
    expect(
      container.querySelector('[data-pool-assign-removed-signin="google-antigravity:node-old"]')?.textContent,
    ).toContain("Old Laptop");
    expect(text).toContain("Computers stay signed in.");

    // Runtime owner invariant: never say "owner" or "belongs to".
    expect(text.toLowerCase()).not.toContain("owner");
    expect(text.toLowerCase()).not.toContain("belongs to");
  });

  it("lists only the sign-ins actually being added, never the whole after-list", () => {
    const existingId = "google-antigravity:node-existing~agy-d1";
    const addedId = "google-antigravity:node-new~agy-d2";

    // Case 1: previousHarnessSignInRefs is present and addedHarnessSignIns mistakenly includes an already-present sign-in.
    const { container, rerender } = render(
      card({
        change: {
          kind: "pool-assign",
          poolId: "g1",
          poolName: "G1",
          payerSummary: "G1 accounts",
          targetKind: "harness-sign-ins",
          targetId: "g1",
          coversChildren: false,
          harnessSignInRefs: [existingId, addedId],
          previousHarnessSignInRefs: [existingId],
          addedHarnessSignIns: [
            {
              profileId: existingId,
              displayName: "Existing D1",
              harnessName: "Antigravity CLI",
              computerName: "workstation-1",
              home: "agy-d1",
              otherProjectsWarning: ["Legacy"],
            },
            {
              profileId: addedId,
              displayName: "New D2",
              harnessName: "Antigravity CLI",
              computerName: "workstation-2",
              home: "agy-d2",
            },
          ],
        },
      }),
    );

    expect(container.querySelector(`[data-pool-assign-added-signin="${addedId}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-pool-assign-added-signin="${existingId}"]`)).toBeNull();
    expect(container.querySelector(`[data-pool-assign-other-projects-warning="${existingId}"]`)).toBeNull();

    // Case 2: previousHarnessSignInRefs is omitted; harnessSignInRefs carries the whole after-list while addedHarnessSignIns names only the new sign-in.
    rerender(
      card({
        change: {
          kind: "pool-assign",
          poolId: "g1",
          poolName: "G1",
          payerSummary: "G1 accounts",
          targetKind: "harness-sign-ins",
          targetId: "g1",
          coversChildren: false,
          harnessSignInRefs: [existingId, addedId],
          addedHarnessSignIns: [
            {
              profileId: addedId,
              displayName: "New D2",
              harnessName: "Antigravity CLI",
              computerName: "workstation-2",
              home: "agy-d2",
            },
          ],
        },
      }),
    );

    expect(container.querySelector(`[data-pool-assign-added-signin="${addedId}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-pool-assign-added-signin="${existingId}"]`)).toBeNull();
  });

  it("renders allowed-harnesses terms with All compatible for null and invalid previous state", () => {
    const { container, rerender } = render(
      card({
        question: "Nova asks to narrow allowed harnesses for account pool G1",
        change: {
          kind: "pool-assign",
          poolId: "g1",
          poolName: "G1",
          payerSummary: "G1 accounts",
          targetKind: "allowed-harnesses",
          targetId: "g1",
          coversChildren: false,
          allowedHarnesses: ["claude", "arc"],
          previousAllowedHarnesses: null,
        },
      }),
    );

    expect(container.querySelector('[data-pool-fact="previous-allowed-harnesses"]')?.textContent).toBe(
      "All compatible",
    );
    expect(container.querySelector('[data-pool-fact="new-allowed-harnesses"]')?.textContent).toBe("Claude Code, Arc");

    rerender(
      card({
        question:
          "Nova asks to widen which harnesses account pool G1 (paid by G1 accounts) may run on from none allowed (invalid stored value) to all compatible",
        change: {
          kind: "pool-assign",
          poolId: "g1",
          poolName: "G1",
          payerSummary: "G1 accounts",
          targetKind: "allowed-harnesses",
          targetId: "g1",
          coversChildren: false,
          allowedHarnesses: null,
          previousAllowedHarnessesInvalid: true,
        },
      }),
    );

    expect(container.querySelector('[data-pool-fact="previous-allowed-harnesses"]')?.textContent).toBe(
      "None allowed (invalid stored value)",
    );
    expect(container.querySelector('[data-pool-fact="new-allowed-harnesses"]')?.textContent).toBe("All compatible");
    expect(container.querySelector("[data-pool-assign-allowed-widening]")?.textContent).toContain(
      "widen which harnesses account pool G1 may run on from none allowed (invalid stored value) to all compatible",
    );

    const invalidToAll = readPoolAssignChange({
      kind: "pool-assign",
      poolId: "g1",
      poolName: "G1",
      payerSummary: "G1 accounts",
      targetKind: "allowed-harnesses",
      targetId: "g1",
      coversChildren: false,
      allowedHarnesses: null,
      previousAllowedHarnessesInvalid: true,
    })!;
    expect(poolAssignAppliesTo(invalidToAll)).toBe(
      "widen which harnesses account pool G1 (paid by G1 accounts) may run on from none allowed (invalid stored value) to all compatible",
    );

    rerender(
      card({
        question:
          "Nova asks to widen which harnesses account pool G1 (paid by G1 accounts) may run on from none allowed (invalid stored value) to arc and claude",
        change: {
          kind: "pool-assign",
          poolId: "g1",
          poolName: "G1",
          payerSummary: "G1 accounts",
          targetKind: "allowed-harnesses",
          targetId: "g1",
          coversChildren: false,
          allowedHarnesses: ["arc", "claude"],
          previousAllowedHarnessesInvalid: true,
        },
      }),
    );

    expect(container.querySelector('[data-pool-fact="previous-allowed-harnesses"]')?.textContent).toBe(
      "None allowed (invalid stored value)",
    );
    expect(container.querySelector('[data-pool-fact="new-allowed-harnesses"]')?.textContent).toBe("Arc, Claude Code");
    expect(container.querySelector("[data-pool-assign-allowed-widening]")?.textContent).toContain(
      "widen which harnesses account pool G1 may run on from none allowed (invalid stored value) to Arc, Claude Code",
    );

    const invalidToList = readPoolAssignChange({
      kind: "pool-assign",
      poolId: "g1",
      poolName: "G1",
      payerSummary: "G1 accounts",
      targetKind: "allowed-harnesses",
      targetId: "g1",
      coversChildren: false,
      allowedHarnesses: ["arc", "claude"],
      previousAllowedHarnessesInvalid: true,
    })!;
    expect(poolAssignAppliesTo(invalidToList)).toBe(
      "widen which harnesses account pool G1 (paid by G1 accounts) may run on from none allowed (invalid stored value) to Arc, Claude Code",
    );

    // When previousAllowedHarnesses is omitted (undefined), omit Before rather than claiming "All compatible".
    rerender(
      card({
        question: "Nova asks to set allowed harnesses for account pool G1",
        change: {
          kind: "pool-assign",
          poolId: "g1",
          poolName: "G1",
          payerSummary: "G1 accounts",
          targetKind: "allowed-harnesses",
          targetId: "g1",
          coversChildren: false,
          allowedHarnesses: ["claude"],
        },
      }),
    );
    expect(container.querySelector('[data-pool-fact="previous-allowed-harnesses"]')).toBeNull();
    expect(container.querySelector('[data-pool-fact="new-allowed-harnesses"]')?.textContent).toBe("Claude Code");
  });

  it("renders a plain stale refusal for terms_changed / pool-changed and drops Approve while keeping No", async () => {
    const runtimeMessage = "Nothing was changed: this pool changed since it was asked, ask again.";
    mocks.request.mockImplementation(async () => ({
      ok: false,
      error: {
        message: runtimeMessage,
        details: { reason: "terms_changed", what: "pool-changed" },
      },
    }));

    render(
      card({
        question: "Nova asks to narrow allowed harnesses for account pool G1",
        change: {
          kind: "pool-assign",
          poolId: "g1",
          poolName: "G1",
          payerSummary: "G1 accounts",
          targetKind: "allowed-harnesses",
          targetId: "g1",
          coversChildren: false,
          allowedHarnesses: ["claude"],
          previousAllowedHarnesses: null,
        },
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: /Approve/i }));

    await waitFor(() => {
      const stale = document.querySelector("[data-permission-request-stale]");
      expect(stale?.textContent).toBe(runtimeMessage);
      expect(stale?.getAttribute("data-permission-request-stale-what")).toBe("pool-changed");
    });
    expect(screen.queryByRole("button", { name: /Approve/i })).toBeNull();
    expect(screen.getByRole("button", { name: /No/i })).toBeTruthy();
  });

  it("passes every runtime stale-refusal reason union member through untouched to PermissionRequestStaleError and the card data attribute", async () => {
    const reasons: PermissionRequestStaleWhat[] = [
      "billing",
      "uses",
      "pool-missing",
      "pool-renamed",
      "pool-changed",
      "project-missing",
      "project-pool-invalid",
    ];

    for (const reason of reasons) {
      const gw = {
        request: vi.fn(async () => ({
          ok: false,
          error: {
            message: `Stale (${reason})`,
            details: { reason: "terms_changed", what: reason },
          },
        })),
      } as unknown as GatewayClient;

      let caught: unknown;
      try {
        await resolvePermissionRequest(gw, "req-stale", "approve");
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PermissionRequestStaleError);
      expect((caught as PermissionRequestStaleError).what).toBe(reason);
    }

    const runtimeMessage = "Nothing was changed: account pool G1 no longer exists. Ask again.";
    mocks.request.mockImplementation(async () => ({
      ok: false,
      error: {
        message: runtimeMessage,
        details: { reason: "terms_changed", what: "pool-missing" },
      },
    }));

    render(
      card({
        change: {
          kind: "pool-assign",
          poolId: "g1",
          poolName: "G1",
          payerSummary: "G1 accounts",
          targetKind: "allowed-harnesses",
          targetId: "g1",
          coversChildren: false,
          allowedHarnesses: ["claude"],
          previousAllowedHarnesses: null,
        },
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: /Approve/i }));

    await waitFor(() => {
      const stale = document.querySelector("[data-permission-request-stale]");
      expect(stale?.textContent).toBe(runtimeMessage);
      expect(stale?.getAttribute("data-permission-request-stale-what")).toBe("pool-missing");
    });
    expect(screen.queryByRole("button", { name: /Approve/i })).toBeNull();
    expect(screen.getByRole("button", { name: /^No$/i })).toBeTruthy();
  });
});
