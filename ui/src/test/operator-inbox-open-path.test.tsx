/** @vitest-environment jsdom */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OperatorRequest } from "@/gateway/jobsApi";

/**
 * The Inbox's open-a-page action (the bell's, before the unified Inbox): an agent-written path is opened only through
 * `safeAppPath`, in the one action runner every Inbox form uses (`useOperatorActionRunner`), with a real router so
 * "stays put" and "opens" are read from where the router actually is.
 */
const mocks = vi.hoisted(() => ({
  claimAction: vi.fn(async () => ({
    requestId: "request-1",
    claimToken: "claim-token-1", // secret-scan-ok -- fake action lease
    claimedAt: "2026-07-18T00:00:00.000Z",
    leaseExpiresAt: "2026-07-18T00:02:00.000Z",
  })),
  finaliseAction: vi.fn(async () => undefined),
  releaseAction: vi.fn(async () => undefined),
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ id: "gateway" }) }));
vi.mock("@/gateway/jobsApi", () => ({
  useJobsApi: () => ({
    claimOperatorRequestAction: mocks.claimAction,
    finaliseOperatorRequestAction: mocks.finaliseAction,
    releaseOperatorRequestAction: mocks.releaseAction,
    restoreSwappedSettings: vi.fn(),
  }),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useSiteAssist: () => ({ openWithPrompt: vi.fn() }) }));
vi.mock("@/hooks/useProjectAwareNavigate", () => ({ useSelectProjectForNavigation: () => vi.fn() }));
vi.mock("@/monitors/projects", () => ({ assignInitialSessionProject: vi.fn(async () => undefined) }));

import { useOperatorActionRunner } from "@/hooks/useOperatorActionRunner";

function request(path: string): OperatorRequest {
  return {
    id: "request-1",
    token: "token-1",
    question: "A request is waiting for review.",
    source: { kind: "agent", agentId: "passthrough" },
    urgency: "critical",
    channels: ["in-app"],
    status: "pending",
    createdAt: new Date().toISOString(),
    action: { kind: "open_path", path, label: "Open the page" },
  } as OperatorRequest;
}

function Press({ path }: { path: string }) {
  const { runAction } = useOperatorActionRunner();
  const location = useLocation();
  useEffect(() => {
    void runAction(request(path));
    // One press per mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return <span data-testid="where">{`${location.pathname}${location.search}${location.hash}`}</span>;
}

function press(path: string) {
  render(
    <MemoryRouter initialEntries={["/home"]}>
      <Press path={path} />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  cleanup();
  mocks.claimAction.mockClear();
  mocks.finaliseAction.mockClear();
  mocks.releaseAction.mockClear();
});

describe("the Inbox's open-a-page action", () => {
  // The path is written by an agent. One the browser reads as another site is refused before any claim.
  for (const path of ["/\\evil.example/x", "/\t/evil.example/x", "/x/..//evil.example/x", "//evil.example/x"]) {
    it(`refuses ${JSON.stringify(path)} before any claim, and stays put`, async () => {
      press(path);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(mocks.claimAction).not.toHaveBeenCalled();
      expect(screen.getByTestId("where")).toHaveTextContent("/home");
    });
  }

  it("opens an app path as the browser resolves it, after the claim", async () => {
    press("/x/../manage/vault?request=r1#top");
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/manage/vault?request=r1#top"));
    expect(mocks.claimAction).toHaveBeenCalledWith("request-1");
    expect(mocks.finaliseAction).toHaveBeenCalledWith("request-1", "claim-token-1");
  });
});
