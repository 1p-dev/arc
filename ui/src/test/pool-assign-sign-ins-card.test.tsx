/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatPoolAssignAllowedHarnesses, readPoolAssignChange } from "@/components/permissions/pool-assign-change";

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
    expect(formatPoolAssignAllowedHarnesses([])).toBe("Invalid (stored value could not be read)");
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
      unmount();
    }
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
        question: "Nova asks to repair allowed harnesses for account pool G1",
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

    expect(container.querySelector('[data-pool-fact="previous-allowed-harnesses"]')?.textContent).toContain("Invalid");
    expect(container.querySelector('[data-pool-fact="new-allowed-harnesses"]')?.textContent).toBe("All compatible");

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
});
