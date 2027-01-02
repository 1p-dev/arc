/**
 * @vitest-environment jsdom
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OperatorRequest } from "@/gateway/jobsApi";

const VAULT_FIXTURES = JSON.parse(
  readFileSync(path.resolve(__dirname, "../../../runtime/test/fixtures/operator-inbox-vault-requests.json"), "utf8"),
) as Record<"accessPending" | "capabilityPending", OperatorRequest>;

const calls: string[] = [];
const mocks = vi.hoisted(() => ({
  gateway: { id: "gateway" },
  navigate: vi.fn(),
  navigateToChatKickoff: vi.fn(),
  openWithPrompt: vi.fn(),
  selectProject: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  assign: vi.fn(async () => undefined),
  api: {
    claimOperatorRequestAction: vi.fn(),
    finaliseOperatorRequestAction: vi.fn(),
    releaseOperatorRequestAction: vi.fn(),
    restoreSwappedSettings: vi.fn(),
  },
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => mocks.gateway }));
vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => mocks.api }));
vi.mock("react-router-dom", () => ({ useNavigate: () => mocks.navigate }));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError, success: mocks.toastSuccess } }));
vi.mock("@/monitors/projects", () => ({ assignInitialSessionProject: mocks.assign }));
vi.mock("@/lib/chatKickoff", () => ({
  createChatKickoffSessionKey: () => "agent:main:aa:11111111-1111-4111-8111-111111111111",
  navigateToChatKickoff: mocks.navigateToChatKickoff,
}));
vi.mock("@/hooks/useProjectAwareNavigate", () => ({ useSelectProjectForNavigation: () => mocks.selectProject }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useSiteAssist: () => ({ openWithPrompt: mocks.openWithPrompt }) }));

import { runnableAction, useOperatorActionRunner } from "./useOperatorActionRunner";

function request(action: OperatorRequest["action"], extra: Partial<OperatorRequest> = {}): OperatorRequest {
  return {
    id: "request-1",
    question: "Review your Projects?",
    source: { kind: "agent", agentId: "system" },
    status: "pending",
    createdAt: "2026-12-16T12:00:00.000Z",
    projectId: "project-a",
    action,
    ...extra,
  } as OperatorRequest;
}

const OPEN_CHAT = { kind: "open_chat", agentId: "main", prompt: "Load the skill.", label: "Review", projectId: "project-b", hidden: true } as const;

beforeEach(() => {
  calls.length = 0;
  vi.clearAllMocks();
  mocks.api.claimOperatorRequestAction.mockImplementation(async () => {
    calls.push("claim");
    return { requestId: "request-1", claimToken: "lease-1", claimedAt: "t", leaseExpiresAt: "t" }; // secret-scan-ok -- fake lease
  });
  mocks.api.finaliseOperatorRequestAction.mockImplementation(async () => {
    calls.push("finalise");
  });
  mocks.api.releaseOperatorRequestAction.mockImplementation(async () => {
    calls.push("release");
  });
  mocks.assign.mockImplementation(async () => {
    calls.push("assign");
  });
  mocks.navigateToChatKickoff.mockImplementation(() => calls.push("navigate"));
});

describe("useOperatorActionRunner", () => {
  it("opens a chat only after the lease is claimed, the session's project set and the lease finalised", async () => {
    const onOpened = vi.fn(() => calls.push("opened"));
    const { result } = renderHook(() => useOperatorActionRunner({ onOpened }));
    await act(async () => {
      await result.current.runAction(request(OPEN_CHAT));
    });
    expect(calls).toEqual(["claim", "assign", "finalise", "opened", "navigate"]);
    expect(mocks.api.finaliseOperatorRequestAction).toHaveBeenCalledWith("request-1", "lease-1");
    expect(mocks.assign).toHaveBeenCalledWith(mocks.gateway, "agent:main:aa:11111111-1111-4111-8111-111111111111", "project-b");
    expect(mocks.selectProject).toHaveBeenCalledWith("project-b");
    expect(mocks.navigateToChatKickoff).toHaveBeenCalledWith(mocks.navigate, "Load the skill.", "main", {
      sessionKey: "agent:main:aa:11111111-1111-4111-8111-111111111111",
      hidden: true,
    });
    expect(result.current.openingRequestId).toBeNull();
  });

  it("releases the lease and stays put when the chat can't be prepared, and never finalises", async () => {
    mocks.assign.mockImplementation(async () => {
      throw new Error("Project not found.");
    });
    const onOpened = vi.fn();
    const { result } = renderHook(() => useOperatorActionRunner({ onOpened }));
    await act(async () => {
      await result.current.runAction(request(OPEN_CHAT));
    });
    expect(calls).toEqual(["claim", "release"]);
    expect(mocks.api.releaseOperatorRequestAction).toHaveBeenCalledWith("request-1", "lease-1");
    expect(mocks.api.finaliseOperatorRequestAction).not.toHaveBeenCalled();
    expect(onOpened).not.toHaveBeenCalled();
    expect(mocks.navigateToChatKickoff).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith("Project not found.");
  });

  it("does nothing more when another window won the claim", async () => {
    mocks.api.claimOperatorRequestAction.mockImplementation(async () => {
      throw new Error("Already handled in another window.");
    });
    const onOpened = vi.fn();
    const { result } = renderHook(() => useOperatorActionRunner({ onOpened }));
    await act(async () => {
      await result.current.runAction(request(OPEN_CHAT));
    });
    expect(mocks.api.releaseOperatorRequestAction).not.toHaveBeenCalled();
    expect(mocks.api.finaliseOperatorRequestAction).not.toHaveBeenCalled();
    expect(onOpened).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith("Already handled in another window.");
  });

  it("runs Help and a page through the same lease", async () => {
    const onOpened = vi.fn(() => calls.push("opened"));
    const { result } = renderHook(() => useOperatorActionRunner({ onOpened }));
    await act(async () => {
      await result.current.runAction(request({ kind: "site_assist", prompt: "Fix the provider.", label: "Help" } as OperatorRequest["action"]));
    });
    expect(calls).toEqual(["claim", "finalise", "opened"]);
    expect(mocks.openWithPrompt).toHaveBeenCalledWith("Fix the provider.", { forceSend: true });

    calls.length = 0;
    await act(async () => {
      await result.current.runAction(request({ kind: "open_path", path: "/admin/vault?request=r1", label: "Open" } as OperatorRequest["action"]));
    });
    expect(calls).toEqual(["claim", "finalise", "opened"]);
    expect(mocks.navigate).toHaveBeenCalledWith("/admin/vault?request=r1");
  });

  it("refuses a page path that leaves the app, before any claim", async () => {
    const { result } = renderHook(() => useOperatorActionRunner());
    for (const path of ["//evil.example/x", "https://evil.example/", "javascript:alert(1)", "admin"]) {
      const req = request({ kind: "open_path", path, label: "Open" } as OperatorRequest["action"]);
      expect(result.current.canRun(req)).toBe(false);
      await act(async () => {
        await result.current.runAction(req);
      });
    }
    expect(mocks.api.claimOperatorRequestAction).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("leaves restoring settings to the runtime, which claims and finishes it itself", async () => {
    mocks.api.restoreSwappedSettings.mockResolvedValue({ ok: true, message: "Your settings are back." });
    const { result } = renderHook(() => useOperatorActionRunner());
    await act(async () => {
      await result.current.runAction(request({ kind: "restore_settings", label: "Restore" } as OperatorRequest["action"]));
    });
    expect(mocks.api.claimOperatorRequestAction).not.toHaveBeenCalled();
    expect(mocks.api.restoreSwappedSettings).toHaveBeenCalledWith("request-1");
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Your settings are back.");
  });

  it("runs one action at a time: a second press while the first is going does nothing", async () => {
    let finish: () => void = () => {};
    mocks.api.claimOperatorRequestAction.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ requestId: "request-1", claimToken: "lease-1", claimedAt: "t", leaseExpiresAt: "t" }); // secret-scan-ok -- fake lease
        }),
    );
    const { result } = renderHook(() => useOperatorActionRunner());
    let first: Promise<void> = Promise.resolve();
    act(() => {
      first = result.current.runAction(request(OPEN_CHAT));
    });
    expect(result.current.openingRequestId).toBe("request-1");
    // Not awaited: with no guard the second press would hang on a claim that never answers.
    act(() => {
      void result.current.runAction(request(OPEN_CHAT, { id: "request-2" }));
    });
    expect(mocks.api.claimOperatorRequestAction).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish();
      await first;
    });
  });

  it("uses a given lease in place of the default one", async () => {
    const lease = {
      claimAction: vi.fn(async () => ({ requestId: "request-1", claimToken: "lease-2", claimedAt: "t", leaseExpiresAt: "t" })), // secret-scan-ok -- fake lease
      finaliseAction: vi.fn(async () => undefined),
      releaseAction: vi.fn(async () => undefined),
    };
    const { result } = renderHook(() => useOperatorActionRunner({ lease }));
    await act(async () => {
      await result.current.runAction(request({ kind: "site_assist", prompt: "Help.", label: "Help" } as OperatorRequest["action"]));
    });
    expect(lease.claimAction).toHaveBeenCalledWith("request-1");
    expect(lease.finaliseAction).toHaveBeenCalledWith("request-1", "lease-2");
    expect(mocks.api.claimOperatorRequestAction).not.toHaveBeenCalled();
  });

  it("knows which actions it can run", () => {
    expect(runnableAction(request(OPEN_CHAT))).not.toBeNull();
    expect(runnableAction(request(undefined))).toBeNull();
    expect(runnableAction(request({ kind: "something_new" } as unknown as OperatorRequest["action"]))).toBeNull();
  });

  it("opens Vault access and capability requests at their safe path and closes the Inbox without claiming or finalising", async () => {
    for (const fixture of [VAULT_FIXTURES.accessPending, VAULT_FIXTURES.capabilityPending]) {
      vi.clearAllMocks();
      calls.length = 0;
      const onOpened = vi.fn(() => calls.push("opened"));
      const { result } = renderHook(() => useOperatorActionRunner({ onOpened }));
      await act(async () => {
        await result.current.runAction(fixture);
      });
      expect(mocks.api.claimOperatorRequestAction).not.toHaveBeenCalled();
      expect(mocks.api.finaliseOperatorRequestAction).not.toHaveBeenCalled();
      expect(onOpened).toHaveBeenCalledTimes(1);
      expect(mocks.navigate).toHaveBeenCalledWith((fixture.action as { path: string }).path);
      expect(result.current.openingRequestId).toBeNull();
    }
  });

  it("opens a job ask's page and closes the Inbox without claiming or finalising it", async () => {
    const onOpened = vi.fn(() => calls.push("opened"));
    const { result } = renderHook(() => useOperatorActionRunner({ onOpened }));
    const jobReq = request(
      { kind: "open_path", path: "/jobs/job-42", label: "Open job" } as OperatorRequest["action"],
      { source: { kind: "job", jobId: "job-42" }, expectReply: false } as Partial<OperatorRequest>,
    );
    await act(async () => {
      await result.current.runAction(jobReq);
    });
    expect(mocks.api.claimOperatorRequestAction).not.toHaveBeenCalled();
    expect(mocks.api.finaliseOperatorRequestAction).not.toHaveBeenCalled();
    expect(onOpened).toHaveBeenCalledTimes(1);
    expect(mocks.navigate).toHaveBeenCalledWith("/jobs/job-42");
    expect(result.current.openingRequestId).toBeNull();
  });
});
