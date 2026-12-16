/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OperatorRequest } from "@/gateway/jobsApi";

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
    question: "q",
    source: { kind: "agent", agentId: "system" },
    status: "pending",
    createdAt: "2026-12-16T12:00:00.000Z",
    projectId: "project-a",
    action,
    ...extra,
  } as OperatorRequest;
}

const OPEN_CHAT = { kind: "open_chat", agentId: "main", prompt: "p", label: "Go", projectId: "project-b" } as const;
const PAGE = (path: string) => ({ kind: "open_path", path, label: "Open" }) as OperatorRequest["action"];

/** A server lease like the runtime's: one live token per request, finalise consumes, release frees. */
function fakeServer() {
  let held: string | null = null;
  let consumed = false;
  let n = 0;
  return {
    get consumed() {
      return consumed;
    },
    get held() {
      return held;
    },
    claim: async (id: string) => {
      calls.push("claim");
      if (consumed) throw new Error("not_pending");
      if (held) throw new Error("action_already_claimed");
      held = `lease-${++n}`;
      return { requestId: id, claimToken: held, claimedAt: "t", leaseExpiresAt: "t" }; // secret-scan-ok -- fake lease
    },
    finalise: async (_id: string, token: string) => {
      calls.push("finalise");
      if (token !== held) throw new Error("claim_lost");
      consumed = true;
    },
    release: async (_id: string, token: string) => {
      calls.push("release");
      if (token === held) held = null;
    },
  };
}

let server: ReturnType<typeof fakeServer>;

beforeEach(() => {
  calls.length = 0;
  vi.clearAllMocks();
  server = fakeServer();
  mocks.api.claimOperatorRequestAction.mockImplementation((id: string) => server.claim(id));
  mocks.api.finaliseOperatorRequestAction.mockImplementation((id: string, t: string) => server.finalise(id, t));
  mocks.api.releaseOperatorRequestAction.mockImplementation((id: string, t: string) => server.release(id, t));
  mocks.assign.mockImplementation(async () => {
    calls.push("assign");
  });
  mocks.navigateToChatKickoff.mockImplementation(() => calls.push("navigate"));
});

describe("attack: exactly one run", () => {
  it("two callers (two windows) racing one request: one claim wins, one finalise, one navigation", async () => {
    const a = renderHook(() => useOperatorActionRunner());
    const b = renderHook(() => useOperatorActionRunner());
    await act(async () => {
      await Promise.all([a.result.current.runAction(request(OPEN_CHAT)), b.result.current.runAction(request(OPEN_CHAT))]);
    });
    expect(mocks.api.finaliseOperatorRequestAction).toHaveBeenCalledTimes(1);
    expect(mocks.navigateToChatKickoff).toHaveBeenCalledTimes(1);
    expect(mocks.toastError).toHaveBeenCalledWith("action_already_claimed");
    expect(server.consumed).toBe(true);
  });

  it("double click in one tick (same closure, no re-render): one press reaches the server, and one runs", async () => {
    const { result } = renderHook(() => useOperatorActionRunner());
    const run = result.current.runAction;
    await act(async () => {
      await Promise.all([run(request(OPEN_CHAT)), run(request(OPEN_CHAT))]);
    });
    // The second press is turned away locally, before the server: the guard is a ref, not a stale closure's state.
    expect(mocks.api.claimOperatorRequestAction).toHaveBeenCalledTimes(1);
    // But only one runs.
    expect(mocks.api.finaliseOperatorRequestAction).toHaveBeenCalledTimes(1);
    expect(mocks.navigateToChatKickoff).toHaveBeenCalledTimes(1);
  });

  it("a second press in the same tick leaves the busy flag set while the first still runs", async () => {
    let finishAssign: () => void = () => {};
    mocks.assign.mockImplementation(
      () =>
        new Promise<undefined>((resolve) => {
          finishAssign = () => resolve(undefined);
        }),
    );
    const { result } = renderHook(() => useOperatorActionRunner());
    const run = result.current.runAction;
    let first: Promise<void> = Promise.resolve();
    await act(async () => {
      first = run(request(OPEN_CHAT));
      await run(request(OPEN_CHAT)); // turned away
    });
    // The first is still between claim and finalise, and the button still reads as busy.
    expect(result.current.openingRequestId).toBe("request-1");
    await act(async () => {
      finishAssign();
      await first;
    });
    expect(mocks.navigateToChatKickoff).toHaveBeenCalledTimes(1);
  });

  it("a failure after the claim releases it, and a retry then runs once", async () => {
    mocks.assign.mockImplementationOnce(async () => {
      throw new Error("Project not found.");
    });
    const { result } = renderHook(() => useOperatorActionRunner());
    await act(async () => {
      await result.current.runAction(request(OPEN_CHAT));
    });
    expect(server.held).toBeNull();
    expect(result.current.openingRequestId).toBeNull();
    await act(async () => {
      await result.current.runAction(request(OPEN_CHAT));
    });
    expect(calls).toEqual(["claim", "release", "claim", "assign", "finalise", "navigate"]);
    expect(server.consumed).toBe(true);
  });

  it("a release that itself fails is swallowed and the runner is free again", async () => {
    mocks.assign.mockImplementationOnce(async () => {
      throw new Error("boom");
    });
    mocks.api.releaseOperatorRequestAction.mockImplementationOnce(async () => {
      throw new Error("offline");
    });
    const { result } = renderHook(() => useOperatorActionRunner());
    await act(async () => {
      await result.current.runAction(request(OPEN_CHAT));
    });
    expect(mocks.toastError).toHaveBeenCalledWith("boom");
    expect(result.current.openingRequestId).toBeNull();
  });

  it("a failure in finalise itself releases the lease (finalise not confirmed)", async () => {
    mocks.api.finaliseOperatorRequestAction.mockImplementationOnce(async () => {
      throw new Error("claim_expired");
    });
    const { result } = renderHook(() => useOperatorActionRunner());
    await act(async () => {
      await result.current.runAction(request({ kind: "site_assist", prompt: "p" } as OperatorRequest["action"]));
    });
    expect(calls).toEqual(["claim", "release"]);
    expect(mocks.openWithPrompt).not.toHaveBeenCalled();
  });

  it("a caller hook that throws after finalise neither releases nor loses the navigation", async () => {
    const onOpened = vi.fn(() => {
      throw new Error("caller blew up");
    });
    const { result } = renderHook(() => useOperatorActionRunner({ onOpened }));
    await act(async () => {
      await result.current.runAction(request(PAGE("/manage/vault?request=r1")));
    });
    expect(mocks.api.releaseOperatorRequestAction).not.toHaveBeenCalled();
    expect(server.consumed).toBe(true);
    // The caller's onOpened is guarded: the page still opens, and nothing reports a failure that wasn't the action's.
    expect(mocks.navigate).toHaveBeenCalledWith("/manage/vault?request=r1");
    expect(mocks.toastError).not.toHaveBeenCalled();
  });
});

describe("attack: open_path shapes", () => {
  const refused = [
    "//evil.example/x",
    "/\\evil.example",
    "\\\\evil.example",
    "\\/evil.example",
    "javascript:alert(1)",
    "%2F%2Fevil.example",
    " /x",
    "./x",
    "../x",
    "",
    "/ x",
    "/\tx",
    "/\t/evil.example/x",
    "/\\\\evil.example/x",
    "/x\u0000y",
  ];
  for (const path of refused) {
    it(`refuses ${JSON.stringify(path)} before any claim`, async () => {
      const { result } = renderHook(() => useOperatorActionRunner());
      expect(runnableAction(request(PAGE(path)))).toBeNull();
      await act(async () => {
        await result.current.runAction(request(PAGE(path)));
      });
      expect(mocks.api.claimOperatorRequestAction).not.toHaveBeenCalled();
    });
  }

  // Encoded segments stay in-app once resolved, so they pass.
  it("lets through in-app paths with encoded or odd segments", () => {
    for (const p of ["/%2F%2Fevil.example", "/%5Cevil.example", "/./x", "/x%20y"]) {
      expect(runnableAction(request(PAGE(p))), p).not.toBeNull();
    }
  });
});

describe("attack: lease override", () => {
  it("finalises only with the token its own claim returned, and never without a claim", async () => {
    const lease = {
      claimAction: vi.fn(async () => {
        throw new Error("refused");
      }),
      finaliseAction: vi.fn(async () => undefined),
      releaseAction: vi.fn(async () => undefined),
    };
    const { result } = renderHook(() => useOperatorActionRunner({ lease }));
    await act(async () => {
      await result.current.runAction(request({ kind: "site_assist", prompt: "p" } as OperatorRequest["action"]));
    });
    expect(lease.finaliseAction).not.toHaveBeenCalled();
    expect(mocks.api.claimOperatorRequestAction).not.toHaveBeenCalled();
    expect(mocks.openWithPrompt).not.toHaveBeenCalled();
  });
});
