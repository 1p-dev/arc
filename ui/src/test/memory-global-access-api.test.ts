import { describe, expect, it, vi } from "vitest";

import {
  getGlobalMemoryAccess,
  setGlobalMemoryAccess,
} from "@/monitors/memory-systems";

describe("Global Memory access API", () => {
  it("uses the dedicated read RPC and direct response shape", async () => {
    const request = vi.fn().mockResolvedValue({
      ok: true,
      payload: { enabled: true, linkPolicy: "use" },
    });

    await expect(
      getGlobalMemoryAccess({ request } as never, "shared-research"),
    ).resolves.toEqual({ enabled: true, linkPolicy: "use" });
    expect(request).toHaveBeenCalledWith("memory_systems.global_access_get", {
      slug: "shared-research",
    });
  });

  it("requires the explicit confirmation flag for global write access", async () => {
    const request = vi.fn().mockResolvedValue({
      ok: true,
      payload: { enabled: true, linkPolicy: "manage" },
    });

    await setGlobalMemoryAccess(
      { request } as never,
      "shared-research",
      { enabled: true, linkPolicy: "manage" },
      true,
    );

    expect(request).toHaveBeenCalledWith("memory_systems.global_access_set", {
      slug: "shared-research",
      enabled: true,
      linkPolicy: "manage",
      confirmGlobalWrite: true,
    });
  });
});
