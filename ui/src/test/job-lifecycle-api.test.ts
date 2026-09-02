/** @vitest-environment jsdom */

// The job page's Stop and Resume controls need client calls of their own. They
// follow closeJob's shape exactly: send the RPC, and on refusal hand the
// caller the server's own error and message rather than a silent false, so the
// operator is told why nothing happened.

import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const request = vi.fn();

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request }),
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

import { useJobsApi } from "@/gateway/jobsApi";

function api() {
  return renderHook(() => useJobsApi()).result.current;
}

describe("job lifecycle client calls", () => {
  beforeEach(() => {
    request.mockReset();
  });

  it("stops a job through job.cancel, with the operator's reason", async () => {
    request.mockResolvedValue({ ok: true, payload: { ok: true } });

    await expect(api().cancelJob("job-1", "Stopped by the operator")).resolves.toEqual({ ok: true });
    expect(request).toHaveBeenCalledWith("job.cancel", {
      jobId: "job-1",
      reason: "Stopped by the operator",
    });
  });

  it("resumes a job through job.resume, with the operator's reason", async () => {
    request.mockResolvedValue({ ok: true, payload: { ok: true } });

    await expect(api().resumeJob("job-1", "Picked back up")).resolves.toEqual({ ok: true });
    expect(request).toHaveBeenCalledWith("job.resume", {
      jobId: "job-1",
      reason: "Picked back up",
    });
  });

  it("passes the server's refusal back instead of swallowing it", async () => {
    request.mockResolvedValue({
      ok: false,
      payload: { error: "pending_review", message: "Job job-1 is awaiting operator input." },
    });

    await expect(api().resumeJob("job-1", "Picked back up")).resolves.toEqual({
      ok: false,
      error: "pending_review",
      message: "Job job-1 is awaiting operator input.",
    });
  });

  it("names the failure even when the server sends no error code", async () => {
    request.mockResolvedValue({ ok: false, payload: undefined });

    await expect(api().cancelJob("job-1", "Stop")).resolves.toEqual({
      ok: false,
      error: "cancel_failed",
      message: undefined,
    });
  });
});
