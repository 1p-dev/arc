/**
 * The `project.avatar.*` gateway handlers
 * (`easyclaw/src/gateway/server-methods/project-avatars.ts`, moved from the
 * registrar in `projects/avatars.ts` by plugin-migration chunk 23).
 *
 * Written in the move series: the registrar had no rpc-level coverage. Pinned:
 * the image-kind refusal (an uploaded image goes through the HTTP route, never
 * this descriptor setter), the empty-projectId pass-through that lets the
 * store answer project_not_found, the error envelopes with their third
 * respond argument, the icon search pass-through, and that BOTH handlers
 * configure the shared storage slot before touching it -- the slot the
 * plugin's /__avatars__ route used to configure first.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const doubles = vi.hoisted(() => ({
  setProjectAvatar: vi.fn(),
  searchProjectIcons: vi.fn(),
  configureProjectAvatarStorage: vi.fn(),
}));

vi.mock("../../easyclaw/src/projects/avatars.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  setProjectAvatar: doubles.setProjectAvatar,
  searchProjectIcons: doubles.searchProjectIcons,
  configureProjectAvatarStorage: doubles.configureProjectAvatarStorage,
}));

import { projectAvatarHandlers } from "../../easyclaw/src/gateway/server-methods/project-avatars.js";

type Call = { ok: boolean; payload?: unknown; error?: { code: string; message: string } };

async function drive(method: string, params: Record<string, unknown>): Promise<Call> {
  let call: Call | undefined;
  await projectAvatarHandlers[method]?.({
    params,
    respond(ok: boolean, payload?: unknown, error?: { code: string; message: string }) {
      call = { ok, payload, error };
    },
  } as any);
  if (!call) throw new Error(`handler ${method} did not respond`);
  return call;
}

beforeEach(() => {
  doubles.setProjectAvatar.mockReset();
  doubles.searchProjectIcons.mockReset();
  doubles.configureProjectAvatarStorage.mockReset();
});

describe("project.avatar.* core handlers", () => {
  it("serves the two names", () => {
    expect(Object.keys(projectAvatarHandlers)).toEqual([
      "project.avatar.set",
      "project.avatar.icons.search",
    ]);
  });

  it("sets a descriptor avatar and refuses the image kind", async () => {
    doubles.setProjectAvatar.mockResolvedValue({ id: "p1", avatar: { kind: "icon" } });
    const ok = await drive("project.avatar.set", {
      projectId: "p1",
      avatar: { kind: "icon", icon: "mdi:rocket" },
    });
    expect(ok).toEqual({
      ok: true,
      payload: { project: { id: "p1", avatar: { kind: "icon" } } },
      error: undefined,
    });
    expect(doubles.setProjectAvatar).toHaveBeenCalledWith("p1", {
      kind: "icon",
      icon: "mdi:rocket",
    });
    expect(doubles.configureProjectAvatarStorage).toHaveBeenCalled();

    // Image bytes go through the HTTP route; the descriptor setter refuses
    // the kind outright, before the store is asked anything.
    const refused = await drive("project.avatar.set", {
      projectId: "p1",
      avatar: { kind: "image", revision: "r1" },
    });
    expect(refused.ok).toBe(false);
    expect(refused.error).toEqual({
      code: "project_avatar_set_failed",
      message: "invalid_project_avatar",
    });
    expect(doubles.setProjectAvatar).toHaveBeenCalledTimes(1);
  });

  it("passes a missing projectId through as the empty string for the store to refuse", async () => {
    doubles.setProjectAvatar.mockRejectedValue(new Error("project_not_found"));
    const call = await drive("project.avatar.set", { avatar: { kind: "icon" } });
    expect(doubles.setProjectAvatar).toHaveBeenCalledWith("", { kind: "icon" });
    expect(call.ok).toBe(false);
    expect(call.error).toEqual({
      code: "project_avatar_set_failed",
      message: "project_not_found",
    });
  });

  it("searches icons with the query coerced to a string, and wraps failures", async () => {
    doubles.searchProjectIcons.mockResolvedValue([{ ref: "mdi:rocket" }]);
    const ok = await drive("project.avatar.icons.search", { query: "rocket" });
    expect(ok).toEqual({ ok: true, payload: { icons: [{ ref: "mdi:rocket" }] }, error: undefined });
    expect(doubles.searchProjectIcons).toHaveBeenCalledWith("rocket");
    expect(doubles.configureProjectAvatarStorage).toHaveBeenCalled();

    doubles.searchProjectIcons.mockRejectedValue(new Error("iconify_unreachable"));
    const failed = await drive("project.avatar.icons.search", { query: 42 });
    expect(doubles.searchProjectIcons).toHaveBeenLastCalledWith("");
    expect(failed.ok).toBe(false);
    expect(failed.error).toEqual({
      code: "project_icon_search_failed",
      message: "iconify_unreachable",
    });
  });
});
